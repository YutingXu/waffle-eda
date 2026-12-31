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
      // Every module the panel's contents depend on (inspector-host.js selectionInputs): one that loads later builds it again.
      await WaffleLazy.need(["WaffleUndoStore", "WaffleEditSummary", "WafflePCBEdit", "WafflePCBLayerBar", "WaffleComponentClasses", "WafflePCBSelectionInspector", "WaffleViaStack", "WafflePartInspector",
        "WaffleSupportPlaceUI", "WafflePCBDrawUI", "WafflePCBText", "WaffleSchObjects", "WaffleLength", "WaffleViaFence", "WaffleDocumentInspector", "WaffleRules", "WaffleStackup", "WaffleSchObjectInspector",
        "WaffleMultichannel", "WaffleLibraryStore", "WaffleGenericPartsUI", "WafflePCBTextInspector"].filter(n => WaffleLazy.modules().includes(n)));
      const h = WaffleNavHost, panel = document.getElementById("inspector");
      // What the panel says: its text, its fields and their values, without the rows other modules add
      // later on their own (the blame line, the datasheet row, the Links section).
      globalThis.__read = () => {
        const out = [];
        const walk = node => {
          if (node.nodeType === 3) { const t = node.textContent.trim(); if (t) out.push(t); return; }
          if (node.nodeType !== 1 || node.matches("[data-butter-datasheet],.blame-line,[data-blame],.intel-links")) return;
          if (node.matches("input,select,textarea")) { out.push("<" + node.tagName + " " + (node.getAttribute("aria-label") || "") + "=" + (node.type === "checkbox" ? node.checked : node.value) + (node.disabled ? " disabled" : "") + ">"); return; }
          if (node.matches("button")) out.push("[" + (node.getAttribute("aria-pressed") ?? node.getAttribute("aria-checked") ?? "") + "]");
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
        // (A title the tooltip module has not taken up yet reads differently from one it has.)
        for (const n of panel.querySelectorAll("[data-tooltip],[title]")) if (mine(n) && !n.closest("[data-butter-datasheet]")) out.push("tip " + (n.hasAttribute("title") ? "(title) " + n.getAttribute("title") : n.dataset.tooltip) + (n.getAttribute("aria-label") ? " named " + n.getAttribute("aria-label") : ""));
        for (const n of panel.querySelectorAll("input")) { const w = n.waffleNumeric; if (w && mine(n)) out.push("stored " + n.getAttribute("aria-label") + " " + JSON.stringify([w.unit, w.storageUnit, w.target, w.declaration && [w.declaration.kind, w.declaration.item?.id, w.declaration.definition?.id, w.declaration.field], w.min, w.max, w.period, w.optional, w.integer, w.textValue])); }
        for (const n of panel.querySelectorAll("select")) if (mine(n)) out.push("choices " + n.getAttribute("aria-label") + " " + [...n.options].map(o => o.value + "=" + o.text).join(","));
        for (const n of panel.querySelectorAll("[placeholder]")) if (mine(n)) out.push("placeholder " + n.placeholder);
        for (const n of panel.querySelectorAll("[data-butter-datasheet]")) out.push("datasheet " + n.dataset.butterDatasheet);
        return out.join("|");
      };
      // An edit in a random walk. One on a locked object is refused and builds the panel again at once; the section
      // headers are finished after the task, as they are before a user's next input.
      globalThis.__walk = async (fn, label, item) => { const done = h.edit(fn, label, [item]); h.flushChrome(); if (done === false) await __frames(); };
      // Objects the test placed leave the board: the locked ones are unlocked first.
      globalThis.__remove = gone => { const set = new Set(gone), d = h.doc(); h.edit(() => { for (const i of gone) delete i.locked; }, "Unlock", gone); return h.edit(() => { d.items = d.items.filter(i => !set.has(i)); }, "Remove many", gone); };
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
        // The last edit's place (View › Jump to last alert) is where the object it was made on now stands.
        const placed = await run(([chosen]) => { const h = WaffleNavHost, o = h.doc().items.find(i => i.id === chosen); h.edit(() => { o.x += .25; }, "Nudge", [o]);
          const t = globalThis.WaffleCamera?.alertTarget?.(), want = WaffleNavCommon.itemBox(h.doc(), h.defs(), o); h.act("undo"); h.flushChrome(); return {kind: t?.kind ?? null, same: JSON.stringify(t?.box) === JSON.stringify(want)}; }, [chosen]);
        assert.deepEqual(placed, {kind: "edit", same: true}, label + ": the last edit's place is the object's box");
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

    // What it says of an object is the same whichever tools were opened before: a board with only a fab preset has the
    // limits of that preset's profile, which the panel loads itself.
    {
      assert.equal(await run(() => !!globalThis.WaffleFabProfiles), false, "nothing has loaded the fab profiles yet");
      const said = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), v = {id: "fab-via", kind: "via", x: 5, y: 5, net: "", layer: "Multi", diameter: .6, drill: .3, viaInPad: true, ipc4761: "VII"};
        h.edit(() => { d.items.push(v); d.fabPreset = {id: "jlcpcb-2l-enig"}; }, "Preset", [v, {doc: d, items: [], fields: ["fabPreset"]}]);
        h.select([v.id]);
        for (const end = Date.now() + 5000; !globalThis.WaffleFabProfiles && Date.now() < end;) await __frames();
        const first = await __quiet(), kind = h.doc().kind;
        await WaffleLazy.need(["via", "viaStack", "viaTemplates", "fabProfiles", "dfm-check", "drc"].flatMap(a => WaffleLazy.forAction(a, kind)));
        h.inspect(); const second = await __quiet();
        h.act("undo"); await __quiet();
        return {first, second};
      });
      assert.match(said.first, /does not offer via-in-pad/);
      assert.equal(said.first, said.second, "a via reads the same before and after the board's tools are opened");
    }

    // Two objects selected: the same rule.
    {
      const [a, b] = kinds[0], other = kinds[1][0];
      await run(async ([a, b]) => { WaffleNavHost.select([a, b]); await __quiet(); }, [a, b]);
      let r = await run(([other]) => { const o = WaffleNavHost.doc().items.find(i => i.id === other); return __after(() => { o.points = o.points.map(p => [p[0] + .01, p[1]]); }, [o]); }, [other]);
      assert.equal(r.kept, true, "two selected, another object moved");
      same(r, "as one built afresh");
      assert.ok(r.shown.includes("2 objects selected|Via|2|") && r.shown.includes("|Vias · 2|"), "and the panel counts both: " + r.shown.slice(r.shown.indexOf("objects selected") - 4, r.shown.indexOf("objects selected") + 160));
      r = await run(([b]) => { const o = WaffleNavHost.doc().items.find(i => i.id === b); return __after(() => { o.x += .5; }, [o]); }, [b]);
      assert.equal(r.kept, false, "two selected, one of them moved: built again");
      same(r, "as one built afresh");
    }

    // A part's placement role names the part it serves (support-placement-ui.js keeps the roles from edit to
    // edit). The served part moves: the panel and the roles stay. It is renamed: both are made again.
    {
      const found = await run(async () => {
        const h = WaffleNavHost, d = h.doc(); try { await WaffleLazy.need("WaffleSupportPlaceUI"); } catch {}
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
      // The library component of the served part: a change of its lifecycle leaves the roles standing
      // (the journal names the definition, as it was); a change of its footprint works them out again.
      const library = edit => run(async ([served, edit]) => {
        const h = WaffleNavHost, o = h.doc().items.find(i => i.id === served), def = h.project().library.find(x => x.id === o.def), before = WaffleSupportPlaceUI.roleStats().worked;
        const out = await __after(() => { if (edit === "state") def.state = def.state === "nrnd" ? "active" : "nrnd"; else def.footprint.pads[0].w += .01; }, [{library: [def]}]);
        return {...out, worked: WaffleSupportPlaceUI.roleStats().worked - before};
      }, [found.served, edit]);
      r = await library("state");
      assert.equal(r.worked, 0, "a lifecycle change of the served part's component leaves the roles standing");
      same(r, "served part's component lifecycle, as afresh");
      r = await library("footprint");
      assert.ok(r.worked > 0, "a footprint change of the served part's component works the roles out again");
      same(r, "served part's component footprint, as afresh");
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
        const arc2 = {kind: "arc", c: [14, 10], r: 2, start: 90, end: 180, ccw: false};
        items.push(track("ft7", Waffle.arcProjection(arc2, 5), nets[1], .3, "Bottom", {arc: arc2}));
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
      r = await to(["ft7"], true, "another curved track, of another net, width and side: the curved tracks' form is put back");
      assert.ok(r.shown.includes("<SELECT Direction=cw>") && r.shown.includes("=" + made.nets[1] + ">"), "and shows its curve and its net");
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), by = id => d.items.find(i => i.id === id), panel = document.getElementById("inspector"), U = Waffle.units, unit = U.normal(h.project().units);
        // (The form is built for the first curve and taken over by the second.)
        h.select(["ft5"]); h.flushChrome(); h.inspect(); await __quiet(); const form = __mark(); h.select(["ft7"]); h.flushChrome(); const taken = __mark() === form;
        const before = JSON.stringify(by("ft5")), radius = [...panel.querySelectorAll("input")].find(i => i.getAttribute("aria-label") === "Radius (" + unit + ")");
        radius.value = String(U.value(3, unit)); radius.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet();
        const out = {taken, radius: by("ft7").arc.r, untouched: JSON.stringify(by("ft5")) === before};
        h.act("undo"); h.flushChrome(); await __quiet(); out.back = by("ft7").arc.r;
        return out;
      });
      assert.deepEqual(r, {taken: true, radius: 3, untouched: true, back: 2}, "the radius field of a kept form changes the curved track it shows");
      await to(["ft1"], true, "and the straight tracks' form is put back");
      await to(["ft6"], false, "a keep-out drawn as a track: a form of its own"); await to(["ft1"], true, "and the tracks' form is put back after it");
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), by = id => d.items.find(i => i.id === id), panel = document.getElementById("inspector");
        const widen = async id => {
          h.select([id]); h.flushChrome(); await __quiet();
          const width = [...panel.querySelectorAll("input")].find(i => i._shows === "width");
          width.value = String(Waffle.units.value(.5, Waffle.units.normal(h.project().units))); width.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet();
          return by(id).width;
        };
        const before = JSON.stringify(by("ft1")), out = {locked: await widen("ft2"), width: await widen("ft3")};
        out.untouched = JSON.stringify(by("ft1")) === before;
        // The vertices are built when asked for, for the track shown now; a form with them built is not kept.
        const kept = __mark(); h.select(["ft1"]); h.flushChrome(); await __quiet();
        const vertices = [...panel.querySelectorAll("details")].find(x => x.querySelector("summary")?.textContent === "Vertices");
        vertices.open = true; vertices.dispatchEvent(new Event("toggle")); await __quiet();
        out.vertices = vertices.querySelectorAll("input").length; out.stayed = __mark() === kept;
        vertices.open = false; vertices.dispatchEvent(new Event("toggle")); await __quiet();
        const first = __mark(); h.select(["ft3"]); h.flushChrome(); await __quiet();
        out.rebuiltAfterVertices = __mark() !== first;
        h.act("undo"); h.flushChrome(); await __quiet();
        return out;
      });
      assert.deepEqual(r, {locked: .35, width: .5, untouched: true, vertices: 4, stayed: true, rebuiltAfterVertices: true}, "a kept track form changes the track it shows, unless it is locked; built vertices end its keeping");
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
        const h = WaffleNavHost, d = h.doc(), pool = ["fv1", "fv2", "fv3", "fv4", "fv5", "ft1", "ft2", "ft3", "ft4", "ft5", "ft6", "ft7"].filter(id => d.items.some(i => i.id === id));
        let seed = 20261205; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const bad = []; let kept = 0, steps = 0;
        for (let k = 0; k < 140 && bad.length < 3; k++) {
          const what = rnd(10), id = pool[rnd(pool.length)], o = d.items.find(i => i.id === id);
          if (what === 0) await __walk(() => { if (o.points) o.points = o.points.map(p => [p[0] + .01, p[1]]); else o.x += .01; }, "Move", o);
          else if (what === 1) await __walk(() => { o.net = o.net ? "" : "WALK"; }, "Net", o);
          else if (what === 2) await __walk(() => { if (o.locked) delete o.locked; else o.locked = true; }, "Lock", o);
          const r = await __to(what === 3 ? [] : [id]); steps++; if (r.kept) kept++;
          for (const [x, y] of [[r.shown, r.afresh], [r.state, r.stateAfresh]]) if (x !== y) { const a = x.split("|"), b = y.split("|"), at = a.findIndex((v, i) => v !== b[i]); bad.push(k + " " + id + ": kept “" + a.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”, afresh “" + b.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”"); }
          if (r.told !== r.toldAfresh) bad.push(k + " " + id + ": canvas description “" + r.told + "”, afresh “" + r.toldAfresh + "”");
        }
        return {bad, kept, steps};
      });
      assert.deepEqual(r.bad, [], "a random walk over the selection reads as built afresh at every step");
      assert.ok(r.kept > r.steps / 3, "and most steps kept what was shown (" + r.kept + " of " + r.steps + ")");
      // The overview put back still opens its disclosures with their contents: the handlers released when a
      // form built afresh set it aside come back.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(); h.select([]); h.flushChrome(); await __quiet();
        // After a rule change no form waits, so the via's is built afresh and the overview is set aside behind it.
        h.edit(() => { d.rules = [...(d.rules || []), {id: "form-probe", type: "clearance", min: .2, scope: "All"}]; }, "Rule", [{doc: d, items: [], fields: ["rules"]}]); h.flushChrome(); await __quiet();
        const overview = __mark(); h.select(["fv1"]); h.flushChrome(); await __quiet(); h.select([]); h.flushChrome(); await __quiet();
        const fold = [...document.querySelectorAll("#inspector details[data-disclosure-key]")].find(x => !x.open && !x.querySelector(".inspector-disclosure-body").childElementCount);
        let result = __mark() !== overview ? "the overview was not put back" : !fold ? "every disclosure of the overview was already built" : null;
        if (!result) {
          fold.querySelector("summary").click(); await __quiet();
          result = fold.open && fold.querySelector(".inspector-disclosure-body").childElementCount > 0;
          fold.querySelector("summary").click(); await __quiet();
        }
        h.act("undo"); h.flushChrome(); await __quiet();
        return result;
      });
      assert.equal(r, true, "a disclosure of the overview put back opens with its contents");
      await run(async () => { const h = WaffleNavHost, d = h.doc(); h.select([]); h.flushChrome(); const gone = d.items.filter(i => /^f[vt]\d$/.test(i.id)); __remove(gone); await __quiet(); });
    }

    // Parts. A part's form serves the next part: every row is given that part's value, a row whose make-up
    // differs is made again in its place, and the placement role follows. A part with rows of its own (no
    // footprint in the library, so no side) has a form of its own.
    {
      const to = async (ids, kept, label) => { const r = await run(ids => __to(ids), ids); if (kept != null) assert.equal(r.kept, kept, label); same(r, label + ": as one built afresh");
        assert.equal(r.told, r.toldAfresh, label + ": the canvas description names the selection"); return r; };
      // With datasheets on, a part's panel has a datasheet row for the part it shows (editor-command-host.js).
      await run(() => WafflePrefs.set("butter.datasheets", true));
      await page.waitForFunction(() => WaffleKeymap.command("butter.datasheets.reader"));
      const made = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), p = h.project(), parts = d.items.filter(i => i.kind === "part" && !i.unionId && !i.groupId);
        await WaffleLazy.need(["WaffleSupportPlaceUI", "WaffleSchObjectInspector"].filter(n => WaffleLazy.modules().includes(n)));
        const by = letter => parts.find(i => i.ref?.startsWith(letter)), R = by("R"), C = by("C"), U = by("U");
        const clone = (of, id, ref, x, more = {}) => { const c = {...structuredClone(of), id, ref, x: of.x + x, y: of.y + 6, ...more}; for (const k in c) if (c[k] === undefined) delete c[k]; return c; };
        // A library component with two footprints to choose from, and one with none.
        const lib = h.defs().get(R.def), two = {...structuredClone(lib), id: "form-two", name: "Two footprints", footprints: [{...structuredClone(lib.footprint), name: "FORM_ALT"}]};
        const none = {...structuredClone(lib), id: "form-none", name: "No footprint"}; delete none.footprint; delete none.footprints;
        // And one marked deprecated: its parts' panel carries a notice after the library rows.
        const old = {...structuredClone(lib), id: "form-old", name: "Old resistor", state: "deprecated"};
        const items = [
          clone(R, "fp1", "R90", 0, {link: undefined}),                                      // no symbol on the sheet
          clone(C, "fp2", "C90", 2, {link: undefined, locked: true, height: .8, parameters: {MPN: "FORM-1", Datasheet: "https://example.com/form.pdf"}}),
          clone(U, "fp3", "U90", 4, {layer: "Bottom", angle: 180}),
          clone(R, "fp4", "R91", 6, {showRef: false, showValue: false, value: "4.7 kΩ"}),
          clone(R, "fp5", "R92", 8, {def: "form-two", link: undefined}),
          clone(R, "fp6", "R93", 10, {def: "form-none", link: undefined}),
          clone(C, "fp7", "X94", 12, {link: undefined, parameters: {A: "1", B: "2", HelpURL: "https://example.com/help"}}),
          clone(R, "fp8", "R95", 14, {link: undefined}), clone(R, "fp9", "R96", 16, {link: undefined}),
          clone(R, "fpg", "R97", 18, {link: undefined, resolvedFrom: "generic-resistor"}),         // a placeholder resolved to a real part
          clone(R, "fpo", "R98", 20, {def: "form-old", link: undefined})];
        delete items[2].angle; // a part that carries no angle shows 0
        h.edit(() => { p.library.push(two, none, old); d.items.push(...items); }, "Add parts", [{doc: d, items}, {library: true}]);
        h.select([]); h.flushChrome(); await __quiet();
        // Selected once before the comparisons: the modules a first part asks for are in the next build.
        for (const id of ["fp1", "fpg"]) { h.select([id]); h.flushChrome(); await __quiet(); }
        h.select([]); h.flushChrome(); await __quiet();
        return {R: R.id, C: C.id, U: U.id, linked: !!R.link, defs: [h.defs().has("form-two"), h.defs().has("form-none"), h.defs().has("form-old")]};
      });
      assert.deepEqual(made.defs, [true, true, true], "the test's library components are in use");
      assert.equal(made.linked, true, "the demo board's parts have symbols on the sheet");
      const field = name => `[...document.querySelectorAll("#inspector input, #inspector select")].find(i => i.getAttribute("aria-label") === ${JSON.stringify(name)})`;
      await to(["fp1"], null, "a part without a symbol");
      let r = await to([made.R], true, "a part with a symbol on the sheet: the form stays");
      assert.ok(r.shown.includes("<INPUT Designator=R1>") || /<INPUT Designator=R\d+>/.test(r.shown), "and shows its designator");
      r = await run(() => !!document.querySelector("#inspector > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading > button"));
      assert.equal(r, true, "with the way to its symbol beside the title");
      r = await to(["fp1"], true, "back to the part without one: the form stays");
      assert.ok(r.state.includes("datasheet fp1:"), "and its datasheet row is for it: " + r.state.match(/datasheet [^|]*/)?.[0]);
      // Without the Links section, a kept form that takes the next part in place changes nothing in the panel's
      // own list of children: the datasheet row still follows the part shown.
      await run(() => WafflePrefs.set("butter.links", false));
      await page.waitForFunction(() => !document.querySelector("#inspector > .intel-links"));
      r = await to([made.R], true, "without the Links section, a part with a symbol: the form stays");
      assert.ok(r.state.includes("datasheet " + made.R + ":"), "and its datasheet row is for it: " + r.state.match(/datasheet [^|]*/)?.[0]);
      r = await to(["fp1"], true, "without the Links section, back to the part without one");
      assert.ok(r.state.includes("datasheet fp1:"), "and its datasheet row is for it: " + r.state.match(/datasheet [^|]*/)?.[0]);
      await run(() => WafflePrefs.set("butter.links", true));
      await page.waitForFunction(() => !!document.querySelector("#inspector > .intel-links"));
      // A part whose library component is deprecated has a notice; the next part of a current one has none.
      r = await to(["fpo"], true, "a part whose library component is deprecated: the form stays");
      assert.ok(r.shown.includes("Deprecated component") && r.shown.includes("<SELECT Lifecycle state=deprecated>"), "and it carries the notice and its state");
      r = await to(["fp1"], true, "back to a current component: the form stays");
      assert.ok(!r.shown.includes("Deprecated component") && !r.shown.includes("<SELECT Lifecycle state=deprecated>"), "and the notice and the state are gone");
      await to(["fpo"], true, "and the deprecated one again");
      r = await run(() => !!document.querySelector("#inspector > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading"));
      assert.equal(r, false, "and the way to a symbol is gone");
      // The placement role of each part, in a form taken over from another part: the role it has, the pin it
      // serves by name, and the role chosen by hand. While the role is automatic the pin cannot be chosen, and
      // the select holds that one pin; a role that takes a pin offers them all.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), panel = document.getElementById("inspector"), out = [];
        const role = () => panel.querySelector('select[aria-label="Placement role"]'), pin = () => panel.querySelector('select[aria-label="Target pin"]');
        for (const p of d.items.filter(i => i.kind === "part" && i.link)) {
          h.select(["fp1"]); h.flushChrome(); h.inspect(); await __quiet(); const form = __mark(); h.select([p.id]); h.flushChrome(); await __quiet();
          out.push({ref: p.ref, taken: __mark() === form, said: panel.querySelector(".spc-explain")?.textContent ?? null, role: role()?.value ?? null, by: d.sync?.support?.[p.id]?.kind ?? "", auto: role()?.options[0].text ?? null,
            pin: pin()?.isConnected ? pin().selectedOptions[0]?.text ?? "" : null, pins: pin()?.isConnected ? pin().options.length : 0, locked: pin()?.disabled ?? null});
        }
        // A role that takes a pin, chosen in a form taken over from another part: every pin is on offer, and the choice is the part's.
        const served = d.items.find(i => i.kind === "part" && i.link && !d.sync?.support?.[i.id] && /pin/.test((h.select([i.id]), h.flushChrome(), panel.querySelector(".spc-explain")?.textContent || "")));
        h.select(["fp1"]); h.flushChrome(); h.inspect(); await __quiet(); h.select([served.id]); h.flushChrome(); await __quiet();
        const shown = pin().value; role().value = "pullup"; role().dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome();
        const chosen = structuredClone(d.sync?.support?.[served.id] ?? null), others = Object.keys(d.sync?.support || {}).filter(k => k !== served.id && k.startsWith("fp"));
        await __quiet(); const after = {enabled: !pin().disabled, pins: pin().options.length, same: pin().value === shown};
        h.act("undo"); h.flushChrome(); await __quiet();
        return {out, chosen, wanted: {kind: "pullup", ref: shown.split("\u0000")[0], pin: shown.split("\u0000")[1]}, others, after};
      });
      for (const p of r.out) {
        assert.equal(p.taken, true, p.ref + ": the form built for another part shows it");
        if (p.role === null) continue; // (a part without a role section)
        assert.equal(p.role, p.by, p.ref + ": the role select shows the role chosen by hand, or automatic");
        if (p.said && /pin \S+/.test(p.said) && p.pin !== null) assert.ok(p.said.includes(p.pin.split(" · ")[0]), p.ref + ": the pin select names the pin the part serves: " + p.pin + " in " + p.said);
        if (p.pin !== null && !p.by) assert.deepEqual([p.locked, p.pins], [true, 1], p.ref + ": an automatic role holds its one pin");
        if (p.said && p.by !== "none" && !/No support role/.test(p.said)) assert.ok(/^Automatic \(/.test(p.auto), p.ref + ": the automatic choice names the role found: " + p.auto);
      }
      assert.ok(r.out.some(p => p.by === "none") && r.out.some(p => p.pin && /pin/.test(p.said || "")), "the parts shown include a role turned off by hand and a role with a pin");
      assert.deepEqual(r.chosen, r.wanted, "a role chosen in a taken-over form is stored for the part shown, with the pin shown");
      assert.deepEqual(r.others, [], "and for no other part");
      assert.ok(r.after.enabled && r.after.pins >= 1 && r.after.same, "the pin can then be chosen among all the pins on offer: " + JSON.stringify(r.after));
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
      await to(["fpg"], false, "a part resolved from a placeholder has rows of its own: it is built");
      await to([made.C], true, "and the other parts' form is put back after it");
      // The form of a via waits while a part is shown, and the part's while the via is.
      await run(async () => { const h = WaffleNavHost, d = h.doc(), v = {id: "fpv", kind: "via", x: 3, y: 16, net: "", layer: "Multi", diameter: .6, drill: .3}; h.edit(() => { d.items.push(v); }, "Add", [v]); h.flushChrome(); await __quiet(); });
      await to(["fpv"], null, "a via"); await to(["fp1"], true, "a part after a via: its form is put back"); await to(["fpv"], true, "the via after the part: its form is put back");
      await to([made.C], true, "and the part's form serves another part after that");

      // Every kind of field of a kept form acts on the part shown now and on no other; undo brings it back.
      // Each field is used on a form built for another part and just taken over (an edit may build the form
      // again, so each starts anew).
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), by = id => d.items.find(i => i.id === id), panel = document.getElementById("inspector"), U = Waffle.units, unit = U.normal(h.project().units);
        const input = name => [...panel.querySelectorAll("input, select")].find(i => i.getAttribute("aria-label") === name);
        const out = {taken: []};
        // (The form is built for the first part, so that nothing in it was made for the second.)
        const over = async (a, b) => { h.select([a]); h.flushChrome(); h.inspect(); await __quiet(); const form = __mark(); h.select([b]); h.flushChrome(); out.taken.push(__mark() === form); };
        const type = async (name, text) => { const i = input(name); i.value = text; i.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet(); };
        const press = async node => { node.click(); h.flushChrome(); await __quiet(); };
        const undo = async () => { h.act("undo"); h.flushChrome(); await __quiet(); };
        const other = JSON.stringify(by("fp8")), was = JSON.stringify(by("fp9")), x = by("fp9").x, back = [];
        const use = async (key, act, read) => { await over("fp8", "fp9"); await act(); out[key] = read(); await undo(); back.push(JSON.stringify(by("fp9")) === was && JSON.stringify(by("fp8")) === other); };
        await use("ref", () => type("Designator", "R196"), () => [by("fp9").ref, by("fp8").ref]);                                    // text
        await use("value", () => type("Comment", "22 kΩ"), () => [by("fp9").value, by("fp8").value === JSON.parse(other).value]);    // text read in a unit
        await use("x", () => type("X (" + unit + ")", String(U.value(x + 1.5, unit))), () => [Math.abs(by("fp9").x - (x + 1.5)) < 1e-6, JSON.stringify(by("fp8")) === other]);   // length
        await use("angle", () => type("Rotation (°)", "90"), () => [by("fp9").angle, by("fp8").angle ?? 0]);                         // number
        await use("locked", () => press(input("Locked")), () => [by("fp9").locked === true, !!by("fp8").locked]);                    // switch
        await use("showRef", () => press(input("Show designator")), () => [by("fp9").showRef, by("fp8").showRef ?? null]);           // switch of the part inspector
        await use("height", () => type("3D height (" + unit + ")", String(U.value(1.5, unit))), () => [by("fp9").height, by("fp8").height ?? null]);   // length of the part inspector
        await use("side", () => press([...panel.querySelectorAll('[aria-label="Side"] button')].find(b => b.value === "Bottom")), () => [by("fp9").layer, by("fp8").layer ?? null]);   // segmented control
        // A part on the bottom, shown by a form built for one on top: the other segment brings it to the top.
        await over("fp8", "fp3"); await press([...panel.querySelectorAll('[aria-label="Side"] button')].find(b => b.value === "Top")); out.sideBack = [by("fp3").layer ?? "Top", by("fp8").layer ?? null]; await undo();
        // The placement role (a select of the role module).
        await over("fp8", "fp9"); { const role = input("Placement role"); role.value = "none"; role.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet(); }
        out.role = JSON.stringify([d.sync?.support?.fp9 ?? null, d.sync?.support?.fp8 ?? null]); await undo();
        // The library component's lifecycle (a select): the component of the part shown now.
        await over("fp8", "fp5"); { const life = input("Lifecycle state"); life.value = "review"; life.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet(); }
        out.life = [h.defs().get("form-two").state, h.defs().get(by("fp8").def).state ?? null]; await undo();
        // The choice of footprint (a select made for the part shown now).
        await over("fp8", "fp5"); await type("Footprint", "FORM_ALT");
        out.footprint = [by("fp5").footprintName, by("fp8").footprintName ?? null]; await undo();
        // The way to the symbol (a button) leads to the symbol of the part shown now.
        // (Without the cross-probe, which shows both documents side by side, the button opens the sheet and selects the symbol.)
        const R = d.items.find(i => i.kind === "part" && i.link && i.ref?.startsWith("R")), C = d.items.find(i => i.kind === "part" && i.link && i.ref?.startsWith("C"));
        try { await WaffleLazy.need("WaffleCrossProbe"); } catch {}
        const probe = globalThis.WaffleCrossProbe; globalThis.WaffleCrossProbe = {...probe, probeSelection: () => false};
        await over(R.id, C.id);
        panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading > button").click();
        for (let k = 0; k < 40 && h.doc() === d; k++) await __frames();
        const there = h.doc().items.find(i => i.id === h.selection()[0]);
        out.probe = h.doc() !== d && there?.kind === "part" && String(there.link).split("@")[0] === String(C.link).split("@")[0];
        globalThis.WaffleCrossProbe = probe;
        h.selectDocument(d.id); h.select([]); h.flushChrome(); await __quiet();
        // The button of the role section opens the placement of the part shown now.
        await over("fp8", "fp9");
        const place = [...panel.querySelectorAll(".spc-section button")].find(b => b.textContent.includes("Place next to its pin"));
        if (place) { place.click(); await __quiet(); out.placed = h.selection().join(); WaffleSupportPlaceUI.close?.(); await __quiet(); }
        out.back = back.every(Boolean);
        h.select([]); h.flushChrome(); await __quiet();
        return out;
      });
      const placed = r.placed; delete r.placed;
      assert.deepEqual(r, {taken: Array(14).fill(true), ref: ["R196", "R95"], value: ["22 kΩ", true], x: [true, true], angle: [90, 0], locked: [true, false], showRef: [false, null], height: [1.5, null], side: ["Bottom", null], sideBack: ["Top", null],
        role: JSON.stringify([{kind: "none"}, null]), life: ["review", null], footprint: ["FORM_ALT", null], probe: true, back: true}, "the fields of a kept part form change the part it shows, and no other");
      if (placed !== undefined) assert.equal(placed, "fp9", "the role's button places the part shown now");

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
        // (The form is built for the first part and taken over by the second: its disclosures were made for the first.)
        h.select(["fp8"]); h.flushChrome(); h.inspect(); await __quiet(); const form = section(); h.select(["fp2"]); h.flushChrome(); out.taken = section() === form; await __quiet();
        const fold = () => [...panel.querySelectorAll("details")].find(x => x.querySelector("summary")?.textContent.startsWith("Parameters"));
        fold().open = true; fold().dispatchEvent(new Event("toggle")); await __quiet();
        out.grid = fold().querySelectorAll(".sch-param-name").length;
        const c = await __to(["fp8"]); out.closed = c.shown === c.afresh && c.state === c.stateAfresh && !fold().open;
        const e = await __to(["fp9"]); out.served = e.kept && e.shown === e.afresh;
        const f = await __to(["fp2"]); out.opened = f.shown === f.afresh && f.state === f.stateAfresh && fold().open && fold().querySelectorAll(".sch-param-name").length === 2;
        fold().open = false; fold().dispatchEvent(new Event("toggle")); await __quiet(); h.select([]); h.flushChrome(); await __quiet();
        return out;
      });
      assert.deepEqual(r, {collapsed: true, other: true, again: true, taken: true, grid: 2, closed: true, served: true, opened: true}, "collapsed sections and open disclosures follow the part shown");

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
          const edit = (fn, label) => __walk(fn, label, o);
          if (what === 0) await edit(() => { o.x += .25; o.y -= .125; }, "Move");
          else if (what === 1 && part) await edit(() => { o.angle = ((o.angle || 0) + 90) % 360; }, "Turn");
          else if (what === 2 && part) await edit(() => { o.ref = /^W/.test(o.ref) ? o.ref.slice(1) : "W" + o.ref; }, "Rename");
          else if (what === 3 && part) await edit(() => { o.value = o.value === "1 kΩ" ? "100 nF" : "1 kΩ"; }, "Value");
          else if (what === 4) await edit(() => { if (o.locked) delete o.locked; else o.locked = true; }, "Lock");
          else if (what === 5 && part) await edit(() => { if (o.layer === "Bottom") delete o.layer; else o.layer = "Bottom"; }, "Side");
          else if (what === 6 && part) await edit(() => { if (o.showRef === false) delete o.showRef; else o.showRef = false; }, "Hide");
          else if (what === 7 && part) await edit(() => { if (o.parameters?.Walk) { const {Walk, ...rest} = o.parameters; if (Object.keys(rest).length) o.parameters = rest; else delete o.parameters; } else o.parameters = {...o.parameters, Walk: "https://example.com/" + id}; }, "Parameter");
          else if (what === 8 && part) await edit(() => { if (o.height) delete o.height; else o.height = 1.25; }, "Height");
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
      await run(async () => { const h = WaffleNavHost, d = h.doc(); h.select([]); h.flushChrome(); const gone = d.items.filter(i => /^fp[\dvg]$/.test(i.id)); __remove(gone); await __quiet(); });
    }

    // Graphics, polygons and texts. A drawn graphic's form serves the next: its layer, net and width are
    // shown, and the rows it has or lacks (a net on copper, a width for a stroke, the reshape hint) come and
    // go. A keep-out, a curve and a dimension have forms of their own; so have a pour and a cutout; a text's
    // controls are made again in their place.
    {
      const to = async (ids, kept, label) => { const r = await run(ids => __to(ids), ids); if (kept != null) assert.equal(r.kept, kept, label); same(r, label + ": as one built afresh");
        assert.equal(r.told, r.toldAfresh, label + ": the canvas description names the selection"); return r; };
      const made = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), nets = [...new Set(d.items.map(i => i.net).filter(Boolean))];
        await WaffleLazy.need(["WafflePCBText", "WafflePCBTextInspector", "WafflePCBDrawUI"].filter(n => WaffleLazy.modules().includes(n)));
        const g = (id, layer, pts, more) => ({id, kind: "graphic", layer, width: .15, points: pts, ...more});
        const square = (x, y) => [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]];
        const arc = (x, y) => { const a = {kind: "arc", c: [x, y], r: 1, start: 0, end: 90, ccw: true}; return {arc: a, points: Waffle.arcProjection(a, 5)}; };
        const items = [
          g("fg1", "Silk", [[2, 20], [4, 20]]), g("fg2", "Top", [[2, 21], [4, 21]], {net: nets[0]}),
          g("fg3", "Top", square(6, 20), {fill: true, closed: true, net: nets[1]}), g("fg4", "Bottom", square(8, 20), {fill: true, closed: true}),
          g("fg5", "Mechanical", [[2, 22], [4, 22]], {width: .3}), g("fg6", "Silk", [], arc(11, 20)), g("fg7", "Top", [], {...arc(14, 20), net: nets[0]}),
          g("fg8", "Keepout", [[2, 23], [4, 23]]), g("fg9", "Top", square(10, 23), {fill: true, closed: true, keepout: true, keepoutRestrictions: 3}), g("fg10", "Keepout", [[2, 24], [5, 24]], {width: .4}),
          g("fg11", "Silk", square(12, 23), {closed: true}), g("fg12", "Fixture notes", [[2, 25], [4, 25]]), g("fg13", "Bottom silk", [[2, 26], [4, 26]], {locked: true}),
          g("fg14", "Silk", Waffle.arcProjection({kind: "arc", c: [17, 20], r: 1, start: 0, end: 90, ccw: true}, 5), {arc: true}),   // a curve of an older file: chords marked as an arc
          g("fg15", "Bottom", [[2, 27], [5, 27]], {keepout: true, keepoutRestrictions: 5}),                                         // a keep-out on one copper layer, for tracks and pours only
          {id: "fq1", kind: "polygon", layer: "Top", net: nets[0], closed: true, points: square(20, 20), name: "Pour A"}, {id: "fq2", kind: "polygon", layer: "Bottom", net: nets[1], closed: true, points: square(22, 20), locked: true},
          {id: "fq3", kind: "polygon", layer: "Top", cutout: true, closed: true, points: square(20, 22), name: "Cut A"}, {id: "fq4", kind: "polygon", layer: "Multi", cutout: true, closed: true, points: square(22, 22)},
          {id: "fq5", kind: "polygon", layer: "Fixture notes", cutout: true, closed: true, points: square(24, 22)},
          {id: "fx1", kind: "label", layer: "Silk", x: 26, y: 20, text: "One", size: 1, width: .15}, {id: "fx2", kind: "label", layer: "Bottom silk", x: 26, y: 22, text: "Two\nlines", size: 1.5, width: .2, mirrored: true, angle: 90},
          {id: "fx3", kind: "label", layer: "Silk", x: 26, y: 24, text: "Type", size: 1.2, font: "truetype", bold: true}, {id: "fx4", kind: "label", layer: "Silk", x: 26, y: 26, text: "Framed", size: 1, width: .15, frame: true, locked: true},
          // Texts of the make-up of the first (a stroke font, one line, no frame) that differ in every value it shows.
          {id: "fx5", kind: "label", layer: "Bottom silk", x: 28, y: 20, text: "Five", size: .5, width: .05, angle: 45, justify: "top-left", mirrored: false, bold: true, italic: true, strokeFont: "sans"},
          {id: "fx6", kind: "label", layer: "Top", x: 28, y: 22, text: "Six", size: 2, width: .3, justify: "bottom-right", mirrored: true, strokeFont: "kicad", locked: true},
          // Barcodes of one type and of another; a text on a layer the list does not offer.
          {id: "fx7", kind: "label", layer: "Silk", x: 28, y: 24, text: "B1", size: 4, font: "barcode", barcode: {type: "code39", module: .2, ratio: 2.5, quiet: 10, text: true}},
          {id: "fx8", kind: "label", layer: "Bottom silk", x: 28, y: 26, text: "B2", size: 5, font: "barcode", barcode: {type: "code39", module: .3, ratio: 3, quiet: 4}},
          {id: "fx9", kind: "label", layer: "Fixture notes", x: 28, y: 28, text: "Nine", size: 1, width: .15}];
        items.push({id: "fpd1", kind: "pad", x: 30, y: 20, w: 1, h: 1.2, shape: "rect", layer: "Top", net: nets[0], number: "1"}, {id: "fpd2", kind: "pad", x: 32, y: 20, w: 1.6, h: 1.6, shape: "round", layer: "Multi", drill: .8, net: nets[1], number: "2"},
          // Pads of the make-up of the first two that differ in every value they show, and pads of other make-ups:
          // a slotted hole, a rounded rectangle, a surface pad without paste, one on an inner layer.
          {id: "fpd3", kind: "pad", x: 30, y: 22, w: 2, h: .6, shape: "oval", layer: "Bottom", net: nets[1], angle: 90, maskExpansion: .05, pasteExpansion: -.02},
          {id: "fpd4", kind: "pad", x: 32, y: 22, w: 2.4, h: 1.6, shape: "oval", layer: "Multi", drill: .8, slotLength: 1.6, slotAngle: 30, net: nets[0], number: "4"},
          {id: "fpd5", kind: "pad", x: 30, y: 24, w: 1, h: 1, shape: "roundrect", roundrectRadiusRatio: .2, layer: "Top", number: "5"},
          {id: "fpd6", kind: "pad", x: 32, y: 24, w: 1, h: 1, shape: "rect", layer: "Top", noPaste: true, number: "6"},
          {id: "fpd7", kind: "pad", x: 34, y: 20, w: 2, h: 2, shape: "rect", layer: "Multi", drill: 1.1, plated: false, number: "7", maskExpansion: .1, angle: 45},
          {id: "fpd8", kind: "pad", x: 34, y: 24, w: 1.2, h: 1.2, shape: "rect", layer: "Top", drill: 0, net: nets[0], number: "8", locked: true});
        const dim = WafflePCBDraw.dimensionItem?.("linear", [[2, 28], [8, 28]], {offset: -2}); if (dim) { dim.id = "fgd"; items.push(dim); }
        h.edit(() => { d.items.push(...items); }, "Add drawn objects", items);
        h.select([]); h.flushChrome(); await __quiet();
        for (const id of ["fg1", "fx1", "fq1"]) { h.select([id]); h.flushChrome(); await __quiet(); }
        h.select([]); h.flushChrome(); await __quiet();
        return {nets: nets.slice(0, 2), dim: !!dim, arc: !!Waffle.pathArc(items.find(i => i.id === "fg6")), keepout: items.filter(i => WaffleLayers.isKeepout(i)).map(i => i.id).join()};
      });
      assert.equal(made.arc, true, "the test's curve is a curve"); assert.equal(made.keepout, "fg8,fg9,fg10,fg15", "the test's keep-outs are keep-outs");
      await to(["fg1"], null, "a line on the silkscreen");
      let r = await to(["fg2"], true, "a line on copper with a net: the form stays");
      assert.ok(r.shown.includes("<INPUT Net=" + made.nets[0] + ">") && r.shown.includes("<SELECT Layer=Top>"), "and shows its layer and its net");
      r = await to(["fg3"], true, "a filled region on copper: the form stays");
      assert.ok(!r.shown.includes("<INPUT Width") && r.shown.includes("Drag vertex handles"), "without a width, with the reshape hint");
      await to(["fg4"], true, "a filled region on the other side, without a net: the form stays");
      r = await to(["fg5"], true, "a line on a mechanical layer: the form stays");
      assert.ok(!r.shown.includes("<INPUT Net=") && !r.shown.includes("Drag vertex handles"), "without a net and without the hint");
      await to(["fg11"], true, "a closed outline on the silkscreen: the form stays");
      await to(["fg12"], true, "a line on a layer the board does not list: the form stays");
      await to(["fg13"], true, "a locked line: the form stays");
      await to(["fg3"], true, "and back to the filled region");
      await to(["fg6"], false, "a curve has fields of its own: a form of its own");
      r = await to(["fg7"], true, "a curve on copper: the curves' form stays");
      assert.ok(r.shown.includes("<INPUT Net=" + made.nets[0] + ">"), "and shows its net");
      await to(["fg1"], true, "the lines' form is put back after the curves");
      r = await to(["fg14"], false, "chords marked as a curve in an older file have the curve's fields: a form of their own");
      assert.ok(r.shown.includes("Radius"), "with the radius fitted to them");
      await to(["fg5"], true, "and the lines' form is put back after it");
      await to(["fg8"], false, "a keep-out line: a form of its own");
      r = await to(["fg10"], true, "another keep-out line: the form stays");
      r = await to(["fg15"], true, "a keep-out line on one copper layer, for tracks and pours only: the form stays");
      assert.ok(r.shown.includes("<SELECT Keep-out layer=Bottom>"), "and shows its layer");
      r = await run(() => [...document.querySelectorAll("#inspector [data-keepout-restriction]")].map(i => i.dataset.keepoutRestriction + "=" + i.checked).join());
      assert.ok(/=true/.test(r) && /=false/.test(r), "and what it keeps out: " + r);
      await to(["fg9"], false, "a filled keep-out on one layer: a form of its own");
      await to(["fg8"], true, "and the keep-out lines' form is put back");
      if (made.dim) { await to(["fgd"], false, "a dimension is built"); await to(["fg2"], true, "and the lines' form is put back after it"); }
      await to(["fq1"], null, "a pour");
      await to(["fq2"], true, "another pour: the form stays");
      await to(["fq3"], false, "a cutout has a name and a layer: a form of its own");
      r = await to(["fq4"], true, "a cutout through all layers: the form stays");
      assert.ok(r.shown.includes("<SELECT Layer=Multi>"), "and shows its layer");
      await to(["fq5"], false, "a cutout on a layer the choice does not offer is built");
      await to(["fq1"], true, "the pours' form is put back");
      await to(["fx1"], null, "a text");
      r = await to(["fx2"], true, "a text of two lines, mirrored and turned: the form stays");
      assert.ok(r.shown.includes("Line spacing"), "and has the controls of a text of several lines");
      await to(["fx3"], true, "a TrueType text: the form stays"); await to(["fx4"], true, "a framed, locked text: the form stays"); await to(["fx1"], true, "and back to the first");
      await to(["fx5"], true, "a text of the same make-up, every value other: the form stays"); await to(["fx6"], true, "and another");
      await to(["fx7"], true, "a barcode"); await to(["fx8"], true, "another barcode of its type"); await to(["fx9"], true, "a text on a layer the list does not offer");
      await to(["fx1"], true, "and back to the first");
      // A pad's rows follow its shape, its hole and its layer: a pad of the same rows is shown in the form that stands.
      await to(["fpd1"], null, "a surface pad"); await to(["fpd3"], true, "another surface pad, every value other: the form stays");
      await to(["fpd8"], true, "and another, locked, without a hole");
      await to(["fpd2"], false, "a drilled pad has rows of its own"); await to(["fpd7"], true, "another drilled pad, not plated: the form stays");
      await to(["fpd4"], false, "a slotted hole has rows of its own"); await to(["fpd5"], false, "a rounded rectangle has its corner: a form of its own");
      await to(["fpd6"], false, "a surface pad without paste: a form of its own"); await to(["fpd1"], true, "and the surface pads' form is put back");

      // The fields of a kept form act on the object shown now and on no other. Each is used on a form built
      // for another object and just taken over.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), by = id => d.items.find(i => i.id === id), panel = document.getElementById("inspector"), U = Waffle.units, unit = U.normal(h.project().units);
        const input = name => [...panel.querySelectorAll("input, select, textarea")].find(i => i.getAttribute("aria-label") === name);
        const out = {taken: []}, back = [];
        const over = async (a, b) => { h.select([a]); h.flushChrome(); h.inspect(); await __quiet(); const form = __mark(); h.select([b]); h.flushChrome(); out.taken.push(__mark() === form); };
        const type = async (name, text) => { const i = input(name); i.value = text; i.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet(); };
        const press = async node => { node.click(); h.flushChrome(); await __quiet(); };
        const use = async (key, a, b, act, read) => { const first = JSON.stringify(by(a)), was = JSON.stringify(by(b)); await over(a, b); await act(); out[key] = read(); h.act("undo"); h.flushChrome(); await __quiet();
          back.push(JSON.stringify(by(b)) === was && JSON.stringify(by(a)) === first); };
        await use("layer", "fg1", "fg2", () => type("Layer", "Bottom"), () => [by("fg2").layer, by("fg1").layer]);                                  // select
        await use("net", "fg3", "fg2", () => type("Net", "DRAWN"), () => [by("fg2").net, by("fg3").net === JSON.parse(JSON.stringify(by("fg3"))).net]);   // text
        await use("width", "fg1", "fg5", () => type("Width (" + unit + ")", String(U.value(.5, unit))), () => [by("fg5").width, by("fg1").width]); // length
        await use("lock", "fg1", "fg2", () => press(input("Locked")), () => [by("fg2").locked === true, !!by("fg1").locked]);                       // switch
        // An entry that is no length goes back to the width of the graphic shown now.
        await over("fg1", "fg5"); await type("Width (" + unit + ")", "no length"); out.rejected = input("Width (" + unit + ")").value === String(U.value(by("fg5").width, unit));
        await use("radius", "fg6", "fg7", () => type("Radius (" + unit + ")", String(U.value(2, unit))), () => [by("fg7").arc.r, by("fg6").arc.r]); // length of a curve
        await use("keepLayer", "fg8", "fg10", () => type("Keep-out layer", "Top"), () => [by("fg10").layer, by("fg8").layer]);                      // select of a keep-out
        await use("keeps", "fg8", "fg10", () => press(panel.querySelector('[data-keepout-restriction="via"]')), () => [WafflePCBAppearance.keepoutMask ? WafflePCBAppearance.keepoutMask(by("fg10")) !== WafflePCBAppearance.keepoutMask(by("fg8")) : JSON.stringify(by("fg10")) !== JSON.stringify(by("fg8"))]);   // checkbox
        await use("name", "fq3", "fq4", () => type("Name", "Cut B"), () => [by("fq4").name, by("fq3").name]);                                       // text of a cutout
        await use("cutLayer", "fq3", "fq4", () => type("Layer", "Bottom"), () => [by("fq4").layer, by("fq3").layer]);                               // select of a cutout
        await use("pourLock", "fq1", "fq2", () => press(input("Locked")), () => [!!by("fq2").locked, !!by("fq1").locked]);                          // switch of a pour
        await use("text", "fx1", "fx3", () => type("Text", "Typed"), () => [by("fx3").text, by("fx1").text]);                                       // text area
        await use("height", "fx1", "fx3", () => type("Text height (" + unit + ")", String(U.value(2, unit))), () => [by("fx3").size, by("fx1").size]);   // length of the text module
        await use("textX", "fx1", "fx3", () => type("X (" + unit + ")", String(U.value(30, unit))), () => [by("fx3").x, by("fx1").x]);              // the editor's own field
        await use("textSame", "fx1", "fx5", () => type("Text", "Typed"), () => [by("fx5").text, by("fx1").text]);                                  // a text shown in the controls that stand
        await use("heightSame", "fx1", "fx5", () => type("Text height (" + unit + ")", String(U.value(2, unit))), () => [by("fx5").size, by("fx1").size]);
        await use("boldSame", "fx1", "fx5", () => press(input("Bold")), () => [!!by("fx5").bold, !!by("fx1").bold]);
        await use("justifySame", "fx1", "fx5", () => press(panel.querySelector('[aria-label="Justification"] [aria-label="bottom left"]')), () => [by("fx5").justify, by("fx1").justify ?? null]);
        await over("fx1", "fx5"); await type("Text height (" + unit + ")", "no length"); out.textRejected = input("Text height (" + unit + ")").value === String(U.value(by("fx5").size, unit));
        await use("barcode", "fx7", "fx8", () => type("Narrow bar (" + unit + ")", String(U.value(.4, unit))), () => [by("fx8").barcode.module, by("fx7").barcode.module]);
        await use("padNumber", "fpd1", "fpd3", () => type("Designator", "P3"), () => [by("fpd3").number, by("fpd1").number]);                       // a pad's own fields
        await use("padSize", "fpd1", "fpd3", () => type("X size (" + unit + ")", String(U.value(3, unit))), () => [by("fpd3").w, by("fpd1").w]);
        await use("padMask", "fpd1", "fpd3", () => type("Mask expand (" + unit + ")", String(U.value(.2, unit))), () => [by("fpd3").maskExpansion, by("fpd1").maskExpansion ?? null]);
        await use("padPaste", "fpd1", "fpd3", () => press(input("Paste")), () => [!!by("fpd3").noPaste, !!by("fpd1").noPaste]);
        await use("padLayer", "fpd1", "fpd3", () => type("Layer", "Top"), () => [by("fpd3").layer, by("fpd1").layer]);
        await use("padPlated", "fpd2", "fpd7", () => press(input("Plated")), () => [by("fpd7").plated ?? true, by("fpd2").plated ?? true]);
        await use("padLock", "fpd1", "fpd3", () => press(input("Locked")), () => [!!by("fpd3").locked, !!by("fpd1").locked]);
        await over("fpd1", "fpd3"); await type("X size (" + unit + ")", "no length"); out.padRejected = input("X size (" + unit + ")").value === String(U.value(by("fpd3").w, unit));
        out.padWired = [...panel.querySelectorAll("input")].filter(i => i.waffleNumeric?.target).every(i => i.waffleNumeric.target.itemId === "fpd3");
        out.back = back.every(Boolean);
        h.select([]); h.flushChrome(); await __quiet();
        return out;
      });
      assert.deepEqual(r, {taken: Array(28).fill(true), layer: ["Bottom", "Silk"], net: ["DRAWN", true], width: [.5, .15], lock: [true, false], rejected: true, radius: [2, 1], keepLayer: ["Top", "Keepout"], keeps: [true],
        name: ["Cut B", "Cut A"], cutLayer: ["Bottom", "Top"], pourLock: [false, false], text: ["Typed", "One"], height: [2, 1], textX: [30, 26],
        textSame: ["Typed", "One"], heightSame: [2, 1], boldSame: [false, false], justifySame: ["bottom-left", null], textRejected: true, barcode: [.4, .2],
        padNumber: ["P3", "1"], padSize: [3, 1], padMask: [.2, null], padPaste: [true, false], padLayer: ["Top", "Top"], padPlated: [true, true], padLock: [true, false], padRejected: true, padWired: true,
        back: true}, "the fields of kept forms change the drawn object they show, and no other");

      // The names offered under a net field are the board's, filled when the field takes the focus.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), panel = document.getElementById("inspector"), list = () => [...(document.getElementById("pcbdraw-nets")?.options || [])].map(o => o.value);
        const want = () => { const s = new Set(); for (const i of d.items) { if (i.net) s.add(i.net); if (i.pinNets) for (const n of Object.values(i.pinNets)) if (n) s.add(n); } return [...s].sort((a, b) => a.localeCompare(b, "en", {numeric: true})); };
        const focus = async id => { h.select([id]); h.flushChrome(); await __quiet(); const i = [...panel.querySelectorAll("input")].find(i => i.getAttribute("aria-label") === "Net"); i.dispatchEvent(new FocusEvent("focus")); return JSON.stringify(list()) === JSON.stringify(want()); };
        const out = {first: await focus("fg2")};
        const v = d.items.find(i => i.kind === "via"); h.edit(() => { v.net = "OFFERED"; }, "Net", [v]); h.flushChrome();
        out.added = await focus("fg3") && list().includes("OFFERED");
        h.act("undo"); h.flushChrome();
        out.gone = await focus("fg2") && !list().includes("OFFERED");
        h.select([]); h.flushChrome(); await __quiet();
        return out;
      });
      assert.deepEqual(r, {first: true, added: true, gone: true}, "a net field offers the board's nets as they are when it takes the focus");

      // Seeded random walk over the drawn objects, a part, a via and nothing, with edits between.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), pool = d.items.filter(i => /^f([gqx]|pd)\w+$/.test(i.id)).map(i => i.id).concat(d.items.filter(i => i.kind === "part" || i.kind === "via").slice(0, 3).map(i => i.id));
        let seed = 20261207; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const bad = []; let kept = 0, steps = 0;
        for (let k = 0; k < 260 && bad.length < 3; k++) {
          const what = rnd(14), id = pool[rnd(pool.length)], o = d.items.find(i => i.id === id), drawn = o.kind === "graphic" && !o.dimension;
          const edit = (fn, label) => __walk(fn, label, o);
          if (what === 0 && drawn && !WaffleLayers.isKeepout(o)) await edit(() => { o.layer = ["Top", "Bottom", "Silk", "Mechanical", "Bottom silk"][rnd(5)]; if (!/^(Top|Bottom)$/.test(o.layer)) delete o.net; }, "Layer");
          else if (what === 1 && drawn && /^(Top|Bottom)$/.test(o.layer)) await edit(() => { if (o.net) delete o.net; else o.net = "WALK"; }, "Net");
          else if (what === 2 && drawn) await edit(() => { o.width = o.width === .15 ? .25 : .15; }, "Width");
          else if (what === 3) await edit(() => { if (o.locked) delete o.locked; else o.locked = true; }, "Lock");
          else if (what === 4 && o.points && !o.arc && !o.dimension) await edit(() => { o.points = o.points.map(p => [p[0] + .05, p[1]]); }, "Move");
          else if (what === 5 && o.kind === "label") await edit(() => { o.text = o.text.includes("\n") ? "Single" : o.text + "\nmore"; }, "Text");
          else if (what === 6 && o.kind === "label") await edit(() => { if (o.font) delete o.font; else o.font = "truetype"; }, "Font");
          else if (what === 7 && o.kind === "polygon" && o.cutout) await edit(() => { o.name = o.name ? "" : "Named"; if (!o.name) delete o.name; }, "Name");
          else if (what === 8 && drawn && o.points.length > 2 && !WaffleLayers.isKeepout(o)) await edit(() => { if (o.fill) delete o.fill; else o.fill = true; }, "Fill");
          else if (what === 10 && o.kind === "pad") await edit(() => { if (o.drill > 0) { o.drill = 0; o.layer = "Top"; delete o.slotLength; } else { o.drill = .7; o.layer = "Multi"; } }, "Hole");
          else if (what === 11 && o.kind === "pad") await edit(() => { o.shape = ["rect", "round", "roundrect", "oval"][rnd(4)]; o.w = .8 + rnd(5) * .2; o.net = o.net ? "" : "WALK"; }, "Shape");
          else if (what === 12 && o.kind === "pad") await edit(() => { if (o.noPaste) delete o.noPaste; else o.noPaste = true; if (o.plated === false) delete o.plated; else o.plated = false; o.maskExpansion = rnd(3) * .05; }, "Openings");
          else if (what === 10 && o.kind === "label") await edit(() => { o.size = .4 + rnd(4) * .3; o.justify = ["middle-left", "center", "top-right"][rnd(3)]; if (o.inverted) delete o.inverted; else o.inverted = true; }, "Text style");
          const r = await __to(what === 9 ? [] : [pool[rnd(pool.length)]]); steps++; if (r.kept) kept++;
          for (const [x, y] of [[r.shown, r.afresh], [r.state, r.stateAfresh]]) if (x !== y) { const a = x.split("|"), b = y.split("|"), at = a.findIndex((v, i) => v !== b[i]); bad.push(k + " (" + what + " on " + id + "): kept “" + a.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”, afresh “" + b.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”"); }
          if (r.told !== r.toldAfresh) bad.push(k + ": canvas description “" + r.told + "”, afresh “" + r.toldAfresh + "”");
        }
        return {bad, kept, steps};
      });
      assert.deepEqual(r.bad, [], "a random walk over drawn objects reads as built afresh at every step");
      assert.ok(r.kept > r.steps / 2, "and most steps kept what was shown (" + r.kept + " of " + r.steps + ")");
      await run(async () => { const h = WaffleNavHost, d = h.doc(); h.select([]); h.flushChrome(); const gone = d.items.filter(i => /^f([gqx]|pd)\w+$/.test(i.id)); __remove(gone); await __quiet(); });
    }

    // A board of thousands of objects (the journal keeps a long list differently, and the kept answers follow
    // it through its index): a walk over vias, parts and graphics among them, with edits between.
    {
      const r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), parts = d.items.filter(i => i.kind === "part"), added = [];
        for (let k = 0; k < 2400; k++) added.push({id: "big-v" + k, kind: "via", x: 60 + k % 60, y: 60 + Math.floor(k / 60), net: k % 3 ? "BIG" + k % 7 : "", layer: "Multi", diameter: .6, drill: .3});
        for (let k = 0; k < 600; k++) { const p = {...structuredClone(parts[k % parts.length]), id: "big-p" + k, ref: "B" + k, x: 60 + (k % 30) * 4, y: 120 + Math.floor(k / 30) * 4}; if (k % 4 === 0) delete p.link; if (k % 5 === 0) p.locked = true; added.push(p); }
        for (let k = 0; k < 600; k++) added.push({id: "big-g" + k, kind: "graphic", layer: ["Top", "Bottom", "Silk", "Mechanical"][k % 4], width: .15,
          points: k % 3 ? [[60 + k * .2, 220], [60.1 + k * .2, 221]] : [[60 + k * .2, 222], [60.1 + k * .2, 222], [60.1 + k * .2, 223]], ...(k % 3 ? {} : {fill: true, closed: true}), ...(k % 4 < 2 && k % 5 ? {net: "BIG" + k % 7} : {})});
        h.select([]); h.flushChrome();
        h.edit(() => { d.items.push(...added); }, "Add many", added); h.flushChrome(); await __quiet();
        let seed = 20261208; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const bad = []; let kept = 0, steps = 0;
        for (let k = 0; k < 90 && bad.length < 3; k++) {
          const what = rnd(10), o = added[rnd(added.length)], next = added[rnd(added.length)];
          const edit = (fn, label) => __walk(fn, label, o);
          if (what === 0) await edit(() => { if (o.points) o.points = o.points.map(p => [p[0] + .05, p[1]]); else { o.x += .25; o.y += .25; } }, "Move");
          else if (what === 1 && o.kind !== "part") await edit(() => { if (o.net) delete o.net; else o.net = "BIGWALK"; if (o.kind === "via") o.net ||= ""; }, "Net");
          else if (what === 2) await edit(() => { if (o.locked) delete o.locked; else o.locked = true; }, "Lock");
          else if (what === 3 && o.kind === "part") await edit(() => { o.ref = o.ref + "x"; o.value = "1 kΩ"; }, "Rename");
          else if (what === 4 && o.kind === "graphic") await edit(() => { o.layer = ["Top", "Bottom", "Silk"][rnd(3)]; if (o.layer === "Silk") delete o.net; }, "Layer");
          else if (what === 5) { const gone = added.splice(rnd(added.length), 1)[0]; if (gone !== next) { h.edit(() => { d.items.splice(d.items.indexOf(gone), 1); }, "Remove", [gone]); h.flushChrome(); } else added.push(gone); }
          const r = await __to(what === 6 ? [] : [next.id]); steps++; if (r.kept) kept++;
          for (const [x, y] of [[r.shown, r.afresh], [r.state, r.stateAfresh]]) if (x !== y) { const a = x.split("|"), b = y.split("|"), at = a.findIndex((v, i) => v !== b[i]); bad.push(k + " (" + what + ", then " + next.id + "): kept “" + a.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”, afresh “" + b.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”"); }
          if (r.told !== r.toldAfresh) bad.push(k + ": canvas description “" + r.told + "”, afresh “" + r.toldAfresh + "”");
        }
        h.select([]); h.flushChrome();
        __remove(d.items.filter(i => i.id.startsWith("big-"))); await __quiet();
        return {bad, kept, steps, objects: added.length, missed: WaffleJournal.stats?.().missed ?? 0};
      });
      assert.deepEqual(r.bad, [], "a random walk on a board of thousands reads as built afresh at every step");
      assert.ok(r.kept > r.steps / 2, "and most steps kept what was shown (" + r.kept + " of " + r.steps + ")");
      assert.equal(r.missed, 0, "the journal missed nothing");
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

    // The board's overview and the selection filter across library changes, and their undo and redo: they show
    // nothing of the library but the class names the parts take from it.
    {
      const r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), panel = document.getElementById("inspector"), out = [], W = WaffleWorkbench, E = WaffleEditSummary;
        h.select([]); await __quiet(); h.inspect(); await __quiet();
        const part = d.items.find(i => i.kind === "part"), def = h.project().library.find(x => x.id === part.def);
        // The tabs, the explorer and the menus show nothing of the library: they are not visited.
        let visited = 0;
        const sync = W.sync, explorer = W.syncExplorer;
        W.sync = (...a) => { visited++; return sync(...a); }; W.syncExplorer = (...a) => { visited++; return explorer(...a); };
        const after = async (label, fn) => {
          const first = panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)"), filter = panel.querySelector(".pcb-edit-filter-section");
          const v0 = visited, t0 = E.stats().tallies;
          fn(); h.flushChrome();
          const kept = panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)") === first, same = panel.querySelector(".pcb-edit-filter-section") === filter;
          const chrome = visited - v0, counted = E.stats().tallies - t0;
          const shown = await __quiet(), state = __state();
          h.inspect();
          out.push({label, kept, filter: same, chrome, counted, shown, state, afresh: await __quiet(), stateAfresh: __state()});
        };
        const parameters = def.parameters;
        await after("a definition's lifecycle", () => h.edit(() => { def.state = def.state === "review" ? "draft" : "review"; }, "Lifecycle", [{library: [def]}]));
        await after("undo the lifecycle", () => h.act("undo"));
        await after("redo the lifecycle", () => h.act("redo"));
        await after("a definition gives its parts a class", () => h.edit(() => { def.parameters = {...parameters, "Component Class": "Library class"}; }, "Class", [{library: [def]}]));
        await after("undo the class", () => h.act("undo"));
        await after("redo the class", () => h.act("redo"));
        await after("undo the class again", () => h.act("undo"));
        // An undo that keeps the display units (a change it declares): recorded at once, no tally reads the board.
        const via = d.items.find(i => i.kind === "via");
        h.act("toggle-units"); h.edit(() => { via.x += .01; }, "Move", [via]); h.act("toggle-units"); await __quiet(); h.inspect(); await __quiet();
        await after("undo that keeps the units", () => h.act("undo"));
        await after("redo that keeps the units", () => h.act("redo"));
        W.sync = sync; W.syncExplorer = explorer;
        return out.map(x => ({...x, names: (x.shown + x.state).includes("Library class")}));
      });
      const want = {"a definition's lifecycle": [true, true], "undo the lifecycle": [true, true], "redo the lifecycle": [true, true],
        "a definition gives its parts a class": [false, false], "undo the class": [false, false], "redo the class": [false, false], "undo the class again": [false, false],
        // (The units are a field of the project: the chrome is visited for them.)
        "undo that keeps the units": null, "redo that keeps the units": null};
      for (const x of r) {
        if (want[x.label]) {
          assert.deepEqual([x.kept, x.filter], want[x.label], x.label + ": the overview and the filter kept, or built again");
          assert.equal(x.chrome, 0, x.label + ": the tabs, explorer and menus were not visited");
        }
        assert.equal(x.counted, 0, x.label + ": no tally read the board");
        same(x, x.label + ": as one built afresh");
      }
      assert.equal(r.find(x => x.label === "redo the class").names, true, "the class a definition gives is in the filter");
      assert.equal(r.find(x => x.label === "undo the class").names, false);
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
        return {one, back, twins: d.items.filter(i => i.id === "del-two").length, missed: WaffleJournal.stats?.().missed ?? 0};
      });
      assert.deepEqual(r.one, {sameList: true, length: 0, gone: true, selection: 0}, "one object deleted by its place");
      assert.equal(r.back, true, "undo brings it back");
      assert.equal(r.twins, 0, "two objects under one id are both deleted");
      assert.equal(r.missed, 0, "the journal missed nothing");
    }

    // B5: selectedItems() cache never goes stale on in-place doc.items mutation (unrecorded or recorded).
    {
      const r = await run(() => {
        const h = WaffleNavHost, d = h.doc(), J = WaffleJournal;
        const orig = {id: "sel-cache-1", kind: "via", x: 1, y: 2, net: "", layer: "Multi", diameter: .6, drill: .3};
        d.items.push(orig); h.edit(() => {}, "Add sel-cache", [orig]);
        h.select(["sel-cache-1"]);
        const first = h.selectedItems();
        // In-place splice removal + touch/sync without bumping revision or selectionVersion.
        const idx = d.items.indexOf(orig);
        d.items.splice(idx, 1);
        J.touch(h.project());
        const afterRemoveUnrecorded = h.selectedItems();
        J.sync(h.project());
        const afterRemoveSync = h.selectedItems();
        // Re-insert orig and sync so cache is warm again, then same-length in-place replacement.
        d.items.splice(idx, 0, orig);
        J.touch(h.project()); J.sync(h.project());
        const warmed = h.selectedItems();
        const repl = {...orig, x: 9};
        d.items[idx] = repl;
        J.touch(h.project());
        const whileUnrecorded = h.selectedItems();
        J.sync(h.project());
        const afterSync = h.selectedItems();
        // Clean up.
        d.items.splice(d.items.indexOf(repl), 1);
        h.edit(() => {}, "Remove sel-cache", [repl]);
        return {
          firstRef: first.length === 1 && first[0] === orig,
          afterRemoveUnrecordedLen: afterRemoveUnrecorded.length,
          afterRemoveSyncLen: afterRemoveSync.length,
          warmedRef: warmed.length === 1 && warmed[0] === orig,
          unrecordedRef: whileUnrecorded.length === 1 && whileUnrecorded[0] === repl,
          afterSyncRef: afterSync.length === 1 && afterSync[0] === repl
        };
      });
      assert.deepEqual(r, {firstRef: true, afterRemoveUnrecordedLen: 0, afterRemoveSyncLen: 0, warmedRef: true, unrecordedRef: true, afterSyncRef: true}, "selectedItems() never returns stale cache across in-place doc.items mutations");
    }
    assert.deepEqual(errors, []);
    console.log("PASS Properties stays when an edit names nothing it shows, and always reads as one built afresh");
  } finally { await context.close(); }
};
