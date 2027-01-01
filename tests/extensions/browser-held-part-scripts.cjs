"use strict";
// Scripts and extensions while a person holds a part (issue 915). Move Object changes the live design as the part
// moves, and Escape takes it back, so what a script asks for then begins when the move ends: it reads and plans on the
// design as it was left, and never ends the person's move. A real extension in its worker, and real pointer input.
// Run: node tests/extensions/browser-held-part-scripts.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");

const HOME = [10, 10], HELD = [14, 14], DROP = [16, 14];
const PADS = [["1", -1], ["2", 1.5]].map(([number, x]) => ({number, name: number, x, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}));
const DEF = {id: "d1", name: "R", category: "R", prefix: "R", value: "1k", footprint: {pads: PADS, shapes: []},
  symbol: {pins: PADS.map((p, k) => ({number: p.number, name: p.number, x: k * 10.16 - 5.08, y: 0})), shapes: [{kind: "path", points: [[-2.54, 0], [2.54, 0]]}]}};
const part = (id, [x, y], more) => ({id, kind: "part", def: "d1", ref: id.toUpperCase(), value: "1k", x, y, angle: 0, ...more});
const placed = (id, p) => part(id, p, {layer: "Top", pinNets: {1: "A", 2: "B"}});
const BOARD = [placed("r1", HOME), placed("r2", [30, 20])], SHEET = [part("r1", HOME), part("r2", [30, 30])];
const POUR = [{id: "p", kind: "polygon", layer: "Top", net: "GND", points: [[2, 2], [40, 2], [40, 30], [2, 30]], closed: true, clearance: .2},
  {id: "g", kind: "via", x: 35, y: 25, diameter: 1, drill: .5, layer: "Multi", net: "GND"}];

// h.call runs one API call. h.together runs several without waiting between them. h.via adds a via beside where it
// reads R1. h.port has a command place a power port on R1, and submits it. The last extension reads the design as it stops.
const MAIN = `exports.activate = api => {
  const run = async ([name, ...args]) => { try { return {value: await name.split(".").reduce((o, k) => o[k], api)(...args)}; } catch (e) { return {error: e.message}; } };
  api.commands.register("h.call", (...call) => run(call));
  api.commands.register("h.together", (...calls) => Promise.all(calls.map(run)));
  api.commands.register("h.via", () => api.transaction("Via", async tx => { const r = await api.items.get("r1"); tx.add({kind: "via", x: r.x, y: r.y + 5, diameter: 1, drill: .5, layer: "Multi", net: "A"}); }));
  api.commands.register("h.port", async () => { const r = await api.commands.execute("butter.macros.place-power-port", {ids: ["r1"], pin: "1", net: "GND"}); await api.proposals.submit(r.proposal, "Port"); return r.result.at; });
};`;
const JOB = `let job; exports.activate = a => { a.commands.register("j.go", () => job = a.commands.execute("butter.macros.check-design-rules", {})); }; exports.deactivate = async () => { try { await job; } catch {} };`;
const LEAVING = `let own; exports.activate = a => { own = a; a.commands.register("l.start", () => 1); }; exports.deactivate = async () => { await own.items.get("r1"); };`;

module.exports = async function heldPartScripts(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [], failures = [];
  let checks = 0;
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(15000);
  const check = async (name, run) => {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
    checks++;
    try { await run(); assert.deepEqual(errors.splice(0), [], "page errors"); }
    catch (e) { failures.push(name + ": " + e.message.split("\n").filter(Boolean).slice(0, 8).join(" ")); }
  };
  const at = p => page.evaluate(p => { const h = WaffleNavHost, b = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [b.left + s[0], b.top + s[1]]; }, p);
  const click = async p => { await page.mouse.move(...await at(p)); await page.mouse.down(); await page.mouse.up(); };
  const holding = () => page.evaluate(() => !!WaffleNavHost.drag()?.before);
  const r1 = () => page.evaluate(() => { const i = WaffleNavHost.doc().items.find(i => i.id === "r1"); return [i.x, i.y]; });
  async function setup(kind = "pcb", items = kind === "pcb" ? BOARD : SHEET) {
    await page.evaluate(async ({kind, items, DEF}) => {
      const h = WaffleNavHost, p = Waffle.project("Held", [DEF]), d = p.documents.find(d => d.kind === kind);
      p.documents.find(d => d.kind === "pcb").outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
      d.items = items; d.grid = kind === "pcb" ? .5 : 1;
      await h.replaceProject(p, {force: true, copy: true});
      await h.selectDocument(h.project().documents.find(d => d.kind === kind).id);
      if (kind === "pcb") h.act("view-2d");
      h.setTool("select"); h.view().restoreCamera({...h.view().camera(), cx: 25, cy: 20, scale: 14}); h.canvas().focus(); h.redraw();
      WaffleExtensions.grant("test.held", "write:edits", true);   // (per project)
    }, {kind, items, DEF});
  }
  async function hold() {
    await page.evaluate(() => WaffleNavHost.act("move-object"));
    for (let k = 0; k < 40 && !await page.evaluate(() => !!WaffleNavHost.drag()); k++) { await click(HOME); await page.waitForTimeout(50); }
    await page.mouse.move(...await at(HELD));
    await page.waitForFunction(([x, y]) => { const i = WaffleNavHost.doc().items.find(i => i.id === "r1"); return i.x === x && i.y === y; }, HELD, {timeout: 4000});
  }
  const ENDS = {Escape: () => page.keyboard.press("Escape"), drop: () => click(DROP)};
  // Starts a command and, a while later, says whether it has answered. answer(): what it came to.
  async function ask(id, ...args) {
    await page.evaluate(([id, args]) => { const o = globalThis.__asked = {}; o.run = WaffleExtensions.execute(id, ...args).then(v => { o.done = {value: v ?? null}; }, e => { o.done = {error: e.message}; }); }, [id, args]);
    await page.waitForTimeout(400);
    return {early: await page.evaluate(() => __asked.done), answer: () => page.evaluate(() => __asked.run.then(() => __asked.done))};
  }
  const now = (id, ...args) => page.evaluate(([id, args]) => WaffleExtensions.execute(id, ...args), [id, args]);
  const untimed = v => JSON.parse(JSON.stringify(v, (k, v) => k === "ms" ? undefined : v));   // (how long a check took)
  const waits = async asked => { assert.equal(asked.early, undefined, "answered while the part was held"); assert.ok(await holding(), "the part is still in the hand"); };
  try {
    await page.addInitScript(() => { if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never", "general.efficiency": "always", "butter.macros": true, "routing.livePours": false}})); });
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    for (const [id, main, commands] of [["test.held", MAIN, ["h.call", "h.together", "h.via", "h.port"]], ["test.leaving", LEAVING, ["l.start"]], ["test.job", JOB, ["j.go"]]]) {
      const installed = page.evaluate(async ([id, main, commands]) => { await WaffleLazy.need(["WaffleExtensions", "WaffleRouter", "WafflePolygonPour"]); await WaffleExtensions.install({"main.js": main,
        "waffle-extension.json": JSON.stringify({id, name: id, version: "1.0.0", apiVersion: 1, main: "main.js", timeoutMs: 60000, activationEvents: commands.map(c => "onCommand:" + c),
          permissions: ["read:project", "ui:command", "write:edits", "outputs:write"]})}); }, [id, main, commands]);
      await page.getByRole("button", {name: "Install", exact: true}).click();
      await installed;
    }

    // What a call asked for in the hold answers is what it answers when asked after it.
    const READS = [["items.get", "r1"], ["items.list"], ["items.count", {bounds: [12, 12, 17, 16]}], ["parts.list", {}], ["parts.pins", "r1"], ["nets.items", "A"], ["selection.items"], ["documents.list"],
      ["query.spatial", [12, 12, 17, 16]], ["query.connectivity"], ["simulation.channel", "A", {neighbours: 3}], ["drc"], ["length"]];
    for (const end of Object.keys(ENDS)) await check("reads of a board wait for the " + end, async () => {
      await setup(); await hold();
      const asked = await ask("h.together", ...READS);
      await waits(asked); await ENDS[end]();
      const got = (await asked.answer()).value;
      assert.deepEqual(await r1(), end === "drop" ? DROP : HOME);
      const after = await now("h.together", ...READS);
      for (const [k, [name]] of READS.entries()) { assert.equal(after[k].error, undefined, "control: " + name); assert.deepEqual(untimed(got[k]), untimed(after[k]), name); }
    });
    await check("the netlist of a sheet waits", async () => {
      await setup("schematic"); await hold();
      const asked = await ask("h.together", ["project.netlist"], ["query.connectivity"]);
      await waits(asked); await ENDS.drop();
      assert.deepEqual((await asked.answer()).value, await now("h.together", ["project.netlist"], ["query.connectivity"]));
    });
    await check("fabrication files asked for in the hold are made after it", async () => {
      await setup(); await hold();
      const asked = await ask("h.call", "outputs.build");
      await waits(asked); await ENDS.drop();
      const {value} = await asked.answer();
      assert.equal(value.error, undefined); assert.ok(value.value.files.length > 3);
    });

    for (const [end, [x, y]] of [["Escape", HOME], ["drop", DROP]]) await check("a transaction begun in the hold is planned after the " + end + " and applies", async () => {
      await setup(); await hold();
      const asked = await ask("h.via");
      await waits(asked); await ENDS[end]();
      const {value, error} = await asked.answer();
      assert.equal(error, undefined); assert.equal(value.applied, 1);
      assert.deepEqual(await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "via").map(i => [i.x, i.y])), [[x, y + 5]]);
    });
    await check("a pour asked for in the hold clears the part where it was put back", async () => {
      await setup("pcb", [...BOARD, ...POUR]); await hold();
      const asked = await ask("h.call", "pour", {});
      await waits(asked); await ENDS.Escape();
      const {value} = await asked.answer();
      assert.equal(value.error, undefined); assert.ok(value.value.applied);
      const faults = (await now("h.call", "drc")).value.violations.filter(v => JSON.stringify(v).includes("GND"));
      assert.deepEqual(faults, []);
      assert.ok(await page.evaluate(() => WaffleNavHost.doc().pcbDrawing.pours.length), "control: copper was poured");
    });
    await check("a command an extension runs in the hold is planned after it", async () => {
      await setup("schematic");
      await page.evaluate(() => WaffleNavHost.select(["r1"]));
      await hold();
      const asked = await ask("h.port");
      await waits(asked); await ENDS.Escape();
      assert.deepEqual(await asked.answer(), {value: [HOME[0] - 5.08, HOME[1]]});
    });
    await check("a read and an edit asked for together: the read has the design before the edit", async () => {
      await setup(); await hold();
      const doc = await page.evaluate(() => WaffleNavHost.doc().id);
      const asked = await ask("h.together", ["items.get", "r1"], ["proposals.submit", {format: "atrium-ai", version: 2, project: "Held",
        ops: [{op: "set", target: "item", document: doc, id: "r1", path: ["value"], before: "1k", after: "2k"}]}, "Value"]);
      await waits(asked); await ENDS.drop();
      const [read, edit] = (await asked.answer()).value;
      assert.equal(edit.value?.applied, 1, JSON.stringify(edit)); assert.equal(read.value.value, "1k");
    });

    for (const command of ["waffle.measure", "waffle.split-right"]) await check(command + " run by an extension leaves the part in the hand", async () => {
      await setup(); await hold();
      const asked = await ask("h.call", "commands.execute", command);
      await waits(asked); await ENDS.drop();
      assert.deepEqual((await asked.answer()).value, {value: true});
      await page.evaluate(() => { WaffleNavHost.act("split-close"); WaffleNavHost.setTool("select"); });
      assert.deepEqual(await page.evaluate(() => { const i = WaffleNavHost.project().documents.find(d => d.kind === "pcb").items.find(i => i.id === "r1"); return [i.x, i.y]; }), DROP);
    });
    await check("another document opened by an extension waits for the drop", async () => {
      await setup(); await hold();
      const [board, sheet] = await page.evaluate(() => ["pcb", "schematic"].map(k => WaffleNavHost.project().documents.find(d => d.kind === k).id));
      const asked = await ask("h.call", "documents.activate", sheet);
      await waits(asked); await ENDS.drop(); await asked.answer();
      assert.equal(await page.evaluate(() => WaffleNavHost.currentId()), sheet);
      assert.deepEqual(await page.evaluate(id => { const i = WaffleNavHost.project().documents.find(d => d.id === id).items.find(i => i.id === "r1"); return [i.x, i.y]; }, board), DROP);
    });
    await check("a selection an extension makes in the hold stands after the drop", async () => {
      await setup(); await hold();
      const asked = await ask("h.call", "selection.set", ["r2"]);
      await waits(asked); await ENDS.drop(); await asked.answer();
      assert.deepEqual(await page.evaluate(() => [...WaffleNavHost.selection()]), ["r2"]);
    });
    await check("the same command from the person ends the move at once, by the app's own command and by the extension's button; without the right the button does nothing", async () => {
      const tool = () => page.evaluate(() => WaffleNavHost.tool());
      await setup(); await hold();
      await page.evaluate(() => WaffleNavHost.act("measure"));
      assert.ok(!await holding()); assert.equal(await tool(), "measure");
      await setup(); assert.equal((await now("h.call", "ui.setStatus", "m", {text: "Measure it", command: "waffle.measure"})).error, undefined);
      await hold();
      const press = async () => { await page.getByRole("button", {name: "Measure it"}).click(); await page.waitForTimeout(400); };
      await page.evaluate(() => WaffleExtensions.grant("test.held", "ui:command", false)); await press();
      assert.ok(await holding(), "refused: the part is still in the hand");
      await page.evaluate(() => WaffleExtensions.grant("test.held", "ui:command", true)); await press();
      assert.ok(!await holding()); assert.equal(await tool(), "measure");
      await page.evaluate(() => WaffleNavHost.setTool("select")); await now("h.call", "ui.clearStatus", "m");
    });
    await check("what is the extension's own does not wait", async () => {
      await setup(); await hold();
      const asked = await ask("h.together", ["storage.set", "k", 1], ["storage.get", "k"], ["units.get"], ["ui.setStatus", "s", {text: "Working"}]);
      assert.ok(asked.early); assert.equal(asked.early.value[1].value, 1); assert.ok(asked.early.value.every(r => !r.error));
      assert.ok(await holding()); await ENDS.Escape();
    });

    await check("calls that wait while the person opens another document are refused, not answered from it", async () => {
      await setup(); await hold();
      const asked = await ask("h.together", ["items.get", "r1"], ["proposals.draft", "transaction", {ops: [{op: "move", id: "r1", dx: 1, dy: 0}]}]);
      await waits(asked);
      await page.evaluate(() => { const h = WaffleNavHost; return h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id); });
      const [read, edit] = (await asked.answer()).value;
      assert.match(read.error, /design changed/); assert.equal(edit.value?.stale, true, JSON.stringify(edit));
    });
    await check("a check that was loading when the part was picked up waits for its end", async () => {
      await setup(); await now("h.call", "drc");
      await page.evaluate(() => { const D = WaffleDRC, own = D.prepare; globalThis.__gate = new Promise(go => { globalThis.__go = go; }); globalThis.WaffleDRC = {...D, prepare: (...a) => __gate.then(() => own?.(...a))}; globalThis.__restore = () => { globalThis.WaffleDRC = D; }; });
      try {
        const asked = await ask("h.call", "drc");
        assert.equal(asked.early, undefined, "control: the check is still loading");
        await hold(); await page.evaluate(() => __go()); await page.waitForTimeout(400);
        assert.equal(await page.evaluate(() => __asked.done), undefined, "answered while the part was held");
        await ENDS.Escape();
        const {value} = await asked.answer(); await page.evaluate(() => __restore());
        assert.deepEqual(untimed(value), untimed(await now("h.call", "drc")));
      } finally { await page.evaluate(() => __restore()); }
    });
    await check("a command of an extension that has not finished when a part is picked up is refused, not planned on it", async () => {
      await setup("pcb", [BOARD[0], placed("r2", [30, 14])]); await page.evaluate(() => WaffleNavHost.select(["r1"]));
      const RULES = ["commands.execute", "butter.macros.check-design-rules", {}];
      await page.evaluate(() => { const L = WaffleLazy, own = L.need; globalThis.__gate = new Promise(go => { globalThis.__go = go; });
        globalThis.WaffleLazy = {...L, need: n => [n].flat().includes("WaffleDRCWorkerSource") ? (globalThis.__hit = true, __gate.then(() => own(n))) : own(n)}; globalThis.__restore = () => { globalThis.WaffleLazy = L; }; });
      try {
        const asked = await ask("h.call", ...RULES);
        assert.equal(asked.early, undefined, "control: the command is still loading"); assert.ok(await page.evaluate(() => __hit), "control: at the gate");
        await hold(); await page.evaluate(() => __go()); await page.waitForTimeout(400); await ENDS.Escape();
        assert.match((await asked.answer()).value.error || "", /(project|design) changed/);
      } finally { await page.evaluate(() => __restore()); }
      assert.equal((await now("h.call", ...RULES)).error, undefined, "control: it runs at rest");
    });
    // The first step of a macro waits, a frame is resized past what the second step asks for, and Escape puts it back.
    const FRAME = {id: "tf", kind: "textframe", x: 20, y: 5, w: 30, h: 10, text: "note"};
    async function macro(during) {
      await setup("schematic", [...SHEET, FRAME]); await page.evaluate(() => WaffleNavHost.select(["tf"]));
      const [id, a, b] = await page.evaluate(() => [Waffle.id(), Waffle.id(), Waffle.id()]), port = (part, net) => ({command: "butter.macros.place-power-port", args: {ids: [part], pin: "1", net}});
      const run = ["commands.execute", "butter.macros.run", {macro: {format: "waffle-macro", version: 1, id, name: "M", alias: "m", steps: [{id: a, ...port("r2", "GND")}, {id: b, ...port("r1", "WIDE"), when: {source: "textframe where width > 32mm"}}]}}];
      await page.evaluate(async () => { const P = await WaffleLazy.need("WaffleProposal"); let first = true; globalThis.__hit = false; globalThis.__gate = new Promise(go => { globalThis.__go = go; });
        globalThis.WaffleProposal = {...P, ready: (...a) => first ? (first = false, __hit = true, __gate.then(() => P.ready(...a))) : P.ready(...a)}; globalThis.__restore = () => { globalThis.WaffleProposal = P; }; });
      try {
        const asked = await ask("h.call", ...run);
        assert.ok(await page.evaluate(() => __hit), "control: at the gate");
        await during(); return (await asked.answer()).value;
      } finally { await page.evaluate(() => __restore()); }
    }
    await check("a frame resized while an extension's command runs is refused too; a click on it is not", async () => {
      const grip = [50, 15], width = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "tf").w);
      const got = await macro(async () => {
        await page.mouse.move(...await at(grip)); await page.mouse.down(); await page.mouse.move(...await at([52, 16])); await page.mouse.move(...await at([54, 15]));
        assert.ok(await width() > 32, "control: resized"); assert.ok(await holding());
        await page.evaluate(() => __go()); await page.waitForTimeout(300); await ENDS.Escape(); await page.mouse.up();
        assert.equal(await width(), 30);
      });
      assert.match(got.error || "", /changed|current/);
      const clicked = await macro(async () => { await click([30, 5]); await page.evaluate(() => __go()); });
      assert.equal(clicked.error, undefined); assert.ok(clicked.value.proposal);
    });
    await check("a command that an extension's input stops leaves no listener", async () => {
      await setup("schematic");
      const live = await page.evaluate(async () => { const h = WaffleNavHost, own = h.on; let live = 0, seen = 0;
        h.on = (type, run) => { const off = own(type, run); if (type !== "move-end") return off; live++; seen++; return () => { live--; return off(); }; };
        try { for (const ids of [["r1"], ["none"], ["none"]]) await WaffleExtensions.execute("h.call", "commands.execute", "butter.macros.place-power-port", {ids, pin: "1", net: "GND"}); } finally { h.on = own; }
        return [seen >= 3, live]; });
      assert.deepEqual(live, [true, 0]);
    });
    await check("calls behind the extension's own switch of documents go on in the document it opened", async () => {
      await setup(); await hold();
      const sheet = await page.evaluate(() => WaffleNavHost.project().documents.find(d => d.kind === "schematic").id);
      const asked = await ask("h.together", ["documents.activate", sheet], ["documents.active"], ["items.count", {}]);
      await waits(asked); await ENDS.drop();
      const got = (await asked.answer()).value;
      assert.equal(got[1].value?.id ?? got[1].value, sheet, JSON.stringify(got)); assert.equal(got[2].error, undefined);
    });
    await check("the last call of a console script has its turn after the drop, though nobody waited for it", async () => {
      await setup(); await hold();
      await page.evaluate(() => { globalThis.__run = WaffleExtensions.runScript('api.selection.set(["r2"]);'); }); await page.waitForTimeout(400);
      assert.ok(await holding()); await ENDS.drop();
      assert.equal(await page.evaluate(() => __run.then(r => r.ok)), true);
      assert.deepEqual(await page.evaluate(() => [...WaffleNavHost.selection()]), ["r2"]);
    });
    await check("an extension whose command waits in the hold can be disabled", async () => {
      await setup(); await page.evaluate(() => WaffleNavHost.select(["r1"]));
      await page.evaluate(async () => { await WaffleLazy.need("WaffleProposal"); const L = WaffleLazy; let open; const gate = new Promise(go => { open = go; }); globalThis.__hit = false;
        globalThis.WaffleLazy = {...L, need: (...a) => { __hit = true; return gate.then(() => L.need(...a)); }}; globalThis.__go = () => { globalThis.WaffleLazy = L; open(); }; });
      try {
        await page.evaluate(() => { WaffleExtensions.execute("j.go").catch(() => {}); });
        await page.waitForFunction(() => __hit); await hold();
      } finally { await page.evaluate(() => { globalThis.__go?.(); delete globalThis.__go; }); }
      await page.waitForTimeout(500);
      const off = await page.evaluate(() => Promise.race([WaffleExtensions.setEnabled("test.job", false).then(() => "off"), new Promise(r => setTimeout(() => r("still waiting"), 3000))]));
      assert.equal(off, "off"); assert.ok(await holding()); await ENDS.Escape();
    });
    await check("an extension that reads as it stops can be disabled in the hold", async () => {
      await setup(); await now("l.start"); await hold();
      const off = await page.evaluate(() => Promise.race([WaffleExtensions.setEnabled("test.leaving", false).then(() => "off"), new Promise(r => setTimeout(() => r("still waiting"), 1500))]));
      assert.equal(off, "off"); assert.ok(await holding()); await ENDS.Escape();
    });
  } finally { await page.close(); }
  if (failures.length) { console.error(failures.join("\n")); throw Error(failures.length + " of " + checks + " held-part script checks failed"); }
  console.log("PASS scripts and extensions while a part is held: " + checks + " checks");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser),
    error => { console.error(error.message); process.exitCode = 1; });
}
