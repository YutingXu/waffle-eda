"use strict";
// Your First Board tutorial (app/packages/onboarding-compat/tutorial.js), headless: the whole tutorial is driven to completion
// with Skip, which runs the same operations as the MCP tools; every step must then complete from
// the project's state (a change subscription), not from a "Next" click. Also: the live key map in
// the instructions, the Altium/KiCad tracks, pause on another project, resume, and the string table.
const assert = require("node:assert/strict");
require("../../app/shell/prefs-theme-i18n/i18n.js");
for (const m of ["project-session", "model", "parts", "sch-objects", "hierarchy", "net-ties", "connectivity", "altium-rules", "pcb-appearance", "pcb-draw", "component-classes",
  "query", "stackup", "viastack", "polygon-pour", "rooms", "rules", "spatial", "drc-pours", "pcb-edit", "eco", "sch-author", "annotate", "messages", "multichannel", "erc",
  "router", "diffpair", "autorouter", "library-panel", "footprint-wizard", "starter-library", "templates", "zip", "pcb-pours", "variants", "bom", "rigid-flex",
  "board-shape", "step-export", "fab-outputs", "impedance", "z-clearance", "flex-drc", "drc", "keymap", "tutorial"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const T = WaffleTutorial, A = Waffle;

// A minimal editor host: the workspace's project slots, the current document, edit() as one undo step, change
// events. A parked slot keeps its project and its folder binding; a replace in a slot drops the binding, as the
// editor's replaceProject closes the folder session.
function fakeHost(project) {
  const slots = [{id: "own", projectEpoch: 1, project, folder: {grant: "own-folder"}}];
  let active = slots[0], current = project.documents[0].id;
  const listeners = new Map(), emit = k => { for (const f of listeners.get(k) || []) f(); };
  const show = () => { const p = active.project; current = (p.documents.find(d => d.kind === "pcb") || p.documents[0]).id; emit("change"); return true; };
  const host = {
    acts: [], infos: [], exported: [], edits: 0,
    project: () => active.project, doc: () => active.project.documents.find(d => d.id === current), currentId: () => current,
    defs: () => new Map(active.project.library.map(d => [d.id, d])), folderProject: () => active.folder,
    selectDocument(id) { if (active.project.documents.some(d => d.id === id)) { current = id; emit("document"); } },
    edit(fn) { const before = JSON.stringify(active.project); try { fn(); } catch (e) { active.project = JSON.parse(before); throw e; } host.edits++; emit("change"); },
    on(k, f) { if (!listeners.has(k)) listeners.set(k, new Set()); listeners.get(k).add(f); return () => listeners.get(k).delete(f); },
    async replaceProject(np) { active.projectEpoch++; active.project = np; active.folder = null; return show(); },
    async openProject(np, o) { assert.equal(o.forceNewSlot, true); slots.push(active = {id: "slot-" + slots.length, projectEpoch: 1, project: np, folder: null}); return show(); },
    async activateProject(id) { const s = slots.find(x => x.id === id); if (!s) return false; active = s; return show(); },
    closeProjectEntry(id) { const i = slots.findIndex(x => x.id === id); if (i < 0 || slots[i] === active) return false; slots.splice(i, 1); return true; },
    session: id => slots.find(s => s.id === id), revision: () => host.edits,
    projects: () => slots.map(s => ({id: s.id, project: s.project, name: s.project.name, active: s === active})), activeProjectId: () => active.id,
    isStarter: () => false, isDirty: () => true, info: s => host.infos.push(s), act: a => host.acts.push(a),
    async exportFile(name, bytes) { host.exported.push({name, size: bytes.length}); return true; }
  };
  return host;
}
const memory = () => { const m = new Map(); return {getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), m}; };
const userProject = () => { const p = WaffleParts.example(); p.name = "My own project"; return p; };

const run = async () => {
  // ---- strings: one table, every step has its texts in every track, t() fills {vars}
  assert.equal(T.STEPS.length, 15);
  for (const s of T.STEPS) for (const k of ["title", "body", "wait", "altium", "kicad"]) assert.ok(T.STRINGS["step." + s.id + "." + k], s.id + "." + k);
  assert.equal(T.t("card.step", {n: 3, total: 15}), "Step 3 of 15");
  // A step that names a dialog's button names it as the dialog labels it.
  const source = f => require("node:fs").readFileSync(require("../support/app-source-paths.cjs").appFile(f), "utf8");
  for (const [step, file, labels] of [["annotate", "annotate.js", ["Update change list", "Annotate"]], ["eco", "eco-view.js", ["Execute changes"]],
    ["autoroute", "autorouter.js", ["Route all"]], ["pour", "polygon-pour-ui.js", ["Pour"]], ["fab", "fab-outputs.js", ["Export fab ZIP"]]]) {
    const text = source(file);
    for (const label of labels) {
      assert.ok(T.STRINGS["step." + step + ".body"].includes(" " + label), step + " step names " + label);
      const shown = label === "Route all" ? text.includes('"Route " + scopes') && text.includes('["all", "All"') : text.includes('"' + label + '"') || text.includes("'" + label + "'");
      assert.ok(shown, file + " has a button " + label);
    }
  }
  const shim = globalThis.WaffleI18n;
  globalThis.WaffleI18n = {t: k => k === "tutorial.title" ? "Ma première carte" : k};
  assert.equal(T.t("title"), "Ma première carte", "routes through WaffleI18n.t when present");
  assert.equal(T.t("intro.start"), "Start", "falls back to the table");
  globalThis.WaffleI18n = shim;

  // ---- keys come from the live key map and follow rebinding and presets
  WaffleKeymap.useStorage(memory());
  const wire = T.STEPS.find(s => s.id === "wire");
  const before = T.keyFor(wire, "schematic");
  assert.ok(before, "the wire step names its key");
  WaffleKeymap.setBindings("route", [{key: "Ctrl+Alt+W", when: ""}]);
  assert.notEqual(T.keyFor(wire, "schematic"), before, "rebinding changes the instruction");
  assert.match(T.keyFor(wire, "schematic"), /W/);
  WaffleKeymap.resetCommand("route");
  assert.equal(T.keyFor(wire, "schematic"), before);
  assert.equal(T.menuPath(wire, "schematic"), "Place › Wire", "menu path without menus comes from the table");

  // ---- the whole tutorial, headless: Skip every step; each completes from state
  const own = userProject(), storage = memory(), host = fakeHost(own), c = T.create(host, {storage, sync: true});
  const events = [];
  c.on(ev => events.push(typeof ev === "string" ? ev : ev.type + ":" + ev.step.id));
  assert.equal(c.state().status, "intro");
  assert.equal(await c.begin({track: "kicad"}), true);
  assert.equal(c.state().status, "running");
  assert.equal(host.project().name, "My first board (tutorial)", "works in a practice project");
  assert.deepEqual(c.returnTo, {id: "own", name: "My own project"}, "keeps the user's project to go back to");
  assert.deepEqual(host.projects().map(e => [e.name, e.active]), [["My own project", false], ["My first board (tutorial)", true]],
    "the practice project opens beside the user's project, which stays open");
  assert.equal(c.state().step, "led");
  const order = [];
  for (let guard = 0; c.state().status === "running" && guard < 20; guard++) {
    const s = c.step(), was = c.index;
    // Nothing completes a step except the state it asks for.
    assert.equal(s.done(c.facts(), c), false, s.id + " is not done before it is performed");
    const moved = await c.skip();
    assert.equal(c.error, "", s.id + ": " + c.error);
    assert.ok(moved && c.index > was, s.id + " completed after Skip");
    order.push(s.id);
  }
  assert.deepEqual(order, T.STEPS.map(s => s.id));
  assert.equal(c.state().status, "finished");
  assert.deepEqual(c.state().skipped.length, 15);
  // The board the skip actions built is real: routed, DRC-clean, poured, with fab files.
  const f = c.facts();
  assert.equal(f.parts.length, 3); assert.equal(f.boardParts.length, 3);
  assert.equal(f.unrouted, 0, "every connection routed");
  assert.ok(f.pour, "GND pour");
  assert.equal(c.ran.drc.errors, 0, "DRC zero");
  assert.equal(c.ran.erc.errors, 0, "ERC zero");
  {
    // Its rule check reads poured copper as the command does: here copper of another net over the pour's.
    const ran = {}, pcb = {...f.pcb, pcbDrawing: {...f.pcb.pcbDrawing, pours: [...f.pcb.pcbDrawing.pours, WafflePCBPours.region([f.outline], "Top", "OTHER", {})]}};
    await T.STEPS.find(s => s.id === "drc").skip({need: async name => globalThis[name], host, ran, show() {}}, {...f, pcb}, {check() {}});
    assert.ok(ran.drc.errors > 0);
  }
  assert.ok(host.exported.length === 1 && /\.zip$/.test(host.exported[0].name) && host.exported[0].size > 1000, JSON.stringify(host.exported));
  assert.ok(host.acts.includes("compile") && host.acts.includes("drc"), "checks also run the real command (Messages)");
  assert.ok(events.includes("done:led") && events.includes("finished"));
  A.validate(JSON.parse(JSON.stringify(host.project())));
  assert.deepEqual(T.progress(storage), {index: 15, total: 15, finished: true, track: "kicad"});
  c.close();
  assert.equal(c.state().status, "closed", "the finished coach closes immediately");
  assert.equal(T.progress(storage).finished, true, "closing keeps the recorded completion");
  c.reopen();
  assert.equal(c.state().status, "finished", "reopening shows the completed board step");
  // Back to the user's own project.
  assert.equal(await c.goBack(), true);
  assert.equal(host.project(), own, "the user's own project comes back as it was");
  assert.deepEqual(host.folderProject(), {grant: "own-folder"}, "still bound to its folder");
  assert.deepEqual(host.projects().map(e => e.name), ["My own project"], "the practice project closes");
  c.dispose();

  // Even a copy with the same IDs is a different project. Interrupt each async step
  // at its module load, then return to the tutorial and retry it normally.
  {
    const h = fakeHost(userProject()), coach = T.create(h, {storage: memory(), sync: true});
    await coach.begin();
    const practice = h.activeProjectId();
    for (const step of T.STEPS) {
      if (["annotate", "erc", "eco", "route", "autoroute", "pour", "drc", "fab"].includes(step.id)) {
        assert.equal(coach.step().id, step.id);
        const copy = A.clone(h.project()), edits = h.edits, acts = h.acts.length;
        const pending = coach.skip();
        await h.openProject(copy, {forceNewSlot: true});
        assert.equal(await pending, false, step.id);
        assert.equal(coach.status, "paused");
        assert.equal(h.edits, edits); assert.equal(h.acts.length, acts); assert.equal(h.exported.length, 0);
        assert.ok(await coach.returnToSandbox());
        assert.equal(h.activeProjectId(), practice);
      }
      assert.ok(await coach.skip(), step.id);
    }
    coach.dispose();
  }

  // Reusing either workspace slot for a same-ID copy must not restore or close the copy.
  {
    const h = fakeHost(userProject()), coach = T.create(h, {storage: memory(), sync: true});
    const pending = coach.begin();
    await h.replaceProject(A.clone(h.project()));
    assert.equal(await pending, false, "the start request predates the new project");
    await coach.begin();
    await h.replaceProject(A.clone(h.project()));
    assert.equal(coach.status, "paused");
    assert.ok(await coach.returnToSandbox());
    assert.equal(h.projects().length, 3, "the replaced practice slot is left alone");
    const sandbox = h.activeProjectId();
    await h.activateProject("own");
    await h.replaceProject(A.clone(h.project()));
    await h.activateProject(sandbox);
    assert.equal(await coach.goBack(), false, "the user's original slot was replaced");
    assert.equal(h.activeProjectId(), sandbox);
    coach.dispose();
  }

  // ---- doing the step by hand (an edit through the host) completes it; work out of order counts
  const h2 = fakeHost(userProject()), c2 = T.create(h2, {storage: memory(), ui: false, sync: true});
  await c2.begin({});
  const f2 = c2.facts(), sch = f2.sch;
  // The user places a resistor first (out of order), then the LED.
  h2.edit(() => WaffleSchAuthor.placePart(h2.project(), {sheet: sch.id, def: "std-r", x: 100, y: 80}));
  assert.equal(c2.state().step, "led", "the resistor alone does not finish the LED step");
  h2.edit(() => WaffleSchAuthor.placePart(h2.project(), {sheet: sch.id, def: "starter-led-0805", x: 130, y: 80}));
  assert.equal(c2.state().step, "connector", "LED done, and the resistor step completed in turn");
  // Annotate: designators are already numbered at placement, so the step waits for Annotate itself.
  await c2.skip(); await c2.skip(); await c2.skip();
  assert.equal(c2.state().step, "annotate");
  h2.edit(() => {});
  assert.equal(c2.state().step, "annotate", "an unrelated edit does not complete Annotate");
  c2.seen.annotate = true; c2.evaluate();
  assert.equal(c2.state().step, "erc", "the Annotate dialog was used");

  // ---- deviation: another project pauses the tutorial; coming back resumes it
  await h2.activateProject("own");
  assert.equal(c2.state().status, "paused", "the user's own project in front pauses the tutorial");
  assert.equal(await c2.returnToSandbox(), true);
  assert.deepEqual([c2.state().status, h2.projects().length, h2.folderProject()], ["running", 2, null], "Back to the tutorial shows its practice project again");
  await h2.replaceProject(userProject());
  assert.equal(c2.state().status, "paused");
  h2.edit(() => { h2.project().name = "Edited elsewhere"; });
  assert.equal(c2.state().status, "paused", "edits in another project change nothing");
  assert.equal(await c2.returnToSandbox(), true);
  assert.equal(c2.state().status, "running"); assert.equal(c2.state().step, "erc");
  assert.deepEqual(h2.projects().map(e => e.name), ["My own project", "Edited elsewhere", "My first board (tutorial)"], "a replaced practice project reopens beside the others");
  c2.dispose();

  // ---- resume: saved progress rebuilds the practice board up to the saved step
  const s3 = memory(), h3 = fakeHost(userProject()), c3 = T.create(h3, {storage: s3, ui: false, sync: true});
  await c3.begin({track: "altium"});
  for (let i = 0; i < 9; i++) await c3.skip();
  assert.equal(c3.state().step, "place");
  c3.close(); c3.dispose();
  assert.deepEqual(T.progress(s3), {index: 9, total: 15, finished: false, track: "altium"});
  const h4 = fakeHost(userProject()), c4 = T.create(h4, {storage: s3, ui: false, sync: true});
  await c4.begin({resume: true});
  assert.equal(c4.state().step, "place", "resumed at the saved step");
  assert.equal(c4.track, "altium");
  assert.ok(c4.facts().outline && c4.facts().synced, "the earlier steps were replayed");
  assert.equal(h4.exported.length, 0, "replay writes no files");
  // Restart forgets the progress.
  await c4.restart();
  assert.equal(c4.state().step, "led");
  assert.equal(T.progress(s3).index, 0);
  c4.dispose();
  console.log("SHIM-OK tutorial");
};
require("../support/async-suite.cjs")(run);
