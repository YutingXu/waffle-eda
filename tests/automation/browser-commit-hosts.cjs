"use strict";
// One change of a design gives the same design wherever it is made (WaffleCommit in app/kernel/transactions/commit.js).
// Each edit below runs in the editor (WaffleNavHost.edit), in a script in the editor, as a proposal reviewed there, as an
// operation of the MCP server, in its run_script, in an extension it runs and as a proposal file it applies. The designs are then compared as data
// with what the edit must leave: what follows it is brought along, or, for an edit that is refused or throws half way,
// nothing at all has changed. The MCP server works on a project folder of its own for every edit.
//
// The expected design is written out here from the fixture, so a fault that every host shares is seen too.
// Run: node tests/automation/browser-commit-hosts.cjs [--tree DIR] (NODE_PATH for Playwright; --tree: another checkout)
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {spawnSync} = require("node:child_process"), {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");
const at = process.argv.indexOf("--tree"), TREE = at > 0 ? path.resolve(process.argv[at + 1]) : path.resolve(__dirname, "../..");
const python = process.env.PYTHON || "python3", clone = v => JSON.parse(JSON.stringify(v));

// ---- The MCP server's side
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-commit-hosts-"));
process.on("exit", () => fs.rmSync(temp, {recursive: true, force: true}));
function py(code, args, input) {
  const r = spawnSync(python, ["-B", "-c", "import json,sys;sys.path.insert(0,sys.argv[1]+'/tests/support')\n" + code, TREE, ...args], {input, encoding: "utf8", maxBuffer: 1 << 28});
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const write = (file, design) => py("from native_sample import write_design\nwrite_design(sys.argv[2],json.load(sys.stdin))", [file], JSON.stringify(design));
const read = file => JSON.parse(py("from native_sample import read_design\nprint(json.dumps(read_design(sys.argv[2])))", [file]));
let folders = 0;
// Runs the server's tools one after another on a folder with this design; returns their answers and the design afterwards.
// (A folder with a released design is copied: its frozen records are files of their own.)
const saved = new Map();
function mcp(design, calls, flags = []) {
  const dir = path.join(temp, "p" + ++folders), file = path.join(dir, "Hosts.waffle");
  if (saved.has(design)) fs.cpSync(saved.get(design), dir, {recursive: true}); else { fs.mkdirSync(dir); write(file, design); saved.set(design, dir + "-as-made"); fs.cpSync(dir, dir + "-as-made", {recursive: true}); }
  const answers = calls.map(call => {
    const [tool, args] = typeof call === "function" ? call(dir) : call;
    const r = spawnSync(python, ["-B", path.join(TREE, "mcp/server.py"), "--project", file, "--allow-write", ...flags, "--cli", tool, "--args", JSON.stringify(args)],
      {encoding: "utf8", maxBuffer: 1 << 28, env: {...process.env, ...hostEnv, ATRIUM_ALLOW_NODE_SCRIPTS: "1"}});
    assert.ok(!r.stderr.includes("Traceback"), r.stderr);
    return {ok: r.status === 0, text: r.stdout + r.stderr, value: r.status === 0 ? JSON.parse(r.stdout) : null};
  });
  return {answers, dir, design: read(file)};
}
// An extension's command that makes one transaction, as a user's own extension folder.
function extension(design, script, mode = "write") {
  const dir = path.join(temp, "extension" + folders); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "waffle-extension.json"), JSON.stringify({id: "test.edit", name: "Edit", version: "1.0.0", apiVersion: 1, main: "main.js", activationEvents: ["onCommand:test.edit"],
    permissions: ["read:project", "write:edits", "ui:command"], contributes: {commands: [{command: "test.edit", title: "Edit", edits: "document"}]}}));
  fs.writeFileSync(path.join(dir, "main.js"), `"use strict";\nexports.activate = api => { api.commands.register("test.edit", async () => (await api.transaction("Edit", tx => { ${script}; })).applied); };\n`);
  return mcp(design, [["run_extension_command", {command: "test.edit", mode}]], ["--extension", dir]);
}
// (The transaction service, built once on a Mac: each Python process would build its own.)
let hostEnv = {};
if (process.platform === "darwin" && !process.env.WAFFLE_FOLDER_MCP_HOST) {
  const out = path.join(temp, "folder-host");
  const built = spawnSync("xcrun", ["swiftc", "-swift-version", "5", path.join(TREE, "native/macos/FolderTransactions.swift"), path.join(TREE, "native/tests/folder-transaction/mcp-main.swift"), "-o", out], {encoding: "utf8"});
  assert.equal(built.status, 0, built.stderr);
  hostEnv = {WAFFLE_FOLDER_MCP_HOST: out}; Object.assign(process.env, hostEnv);
}

// ---- The design: a board with teardrops, attached dimensions and a locked via; a sheet with linked channels and one with
// the only part of a generic definition.
async function fixture() {
  await WaffleLazy.need(["WaffleTeardrops", "WaffleRules", "WaffleRouter", "WafflePCBDraw", "WaffleGenericPartsUI", "WaffleSchChannels"]);
  const A = Waffle, p = WaffleParts.example(), board = p.documents.find(d => d.kind === "pcb"), sheet = p.documents.find(d => d.kind === "schematic");
  const defs = () => new Map(p.library.map(d => [d.id, d])), D = WafflePCBDraw;
  p.name = "Hosts"; board.id = "board"; sheet.id = "sheet";
  board.items.push({id: "locked", kind: "via", x: 90, y: 90, diameter: .6, drill: .3, net: "", layer: "Multi", locked: true}, {id: "free", kind: "via", x: 95, y: 90, diameter: .6, drill: .3, net: "", layer: "Multi"});
  board.items.push({id: "solo", kind: "part", def: board.items.find(i => i.kind === "part").def, ref: "R90", value: "1k", x: 100, y: 90, angle: 0, layer: "Top", pinNets: {}});
  board.items.push({...D.dimensionItem("aligned", [[95, 90], [100, 90]], {offset: 2, refs: [{id: "free"}, {id: "solo", local: [0, 0]}]}), id: "dim"});
  WaffleTeardrops.apply(board, WaffleTeardrops.plan(board, defs(), {}));
  // (The sheet of its own: the example's parts have copies on the board.)
  const page = (id, items) => { const d = {...A.project("x").documents.find(d => d.kind === "schematic"), id, name: id, items}; p.documents.push(d); return d; };
  p.library.push({id: "plain", name: "Plain", prefix: "R", symbol: {shapes: [], pins: [["1", -2.54], ["2", 2.54]].map(([number, x]) => ({number, name: number, x, y: 0}))}});
  const frame = (id, x) => ({id, kind: "textframe", role: "frame", x, y: 0, w: 38.1, h: 25.4, text: id});
  const part = (id, ref, x) => ({id, kind: "part", def: "plain", ref, value: "10k", x, y: 7.62, angle: 0, pinNets: {}});
  page("amps", [frame("f1", 0), frame("f2", 50.8), part("a1", "R71_CH1", 10.16), part("a2", "R71_CH2", 60.96)]).channelGroups = [{id: "g", prefix: "CH", channels:
    [["c1", "CH1", "master", 1, 0, "f1", "a1"], ["c2", "CH2", "linked", 2, 50.8, "f2", "a2"]].map(([id, label, role, ordinal, dx, frameId, a]) => ({id, label, role, ordinal, dx, dy: 0, frameId, members: {a}}))}];
  const lone = page("lone", []);
  const {part: chip} = WaffleGenericParts.place(p, lone, [10.16, 10.16], {family: "resistor", package: "0603", parameters: {}});
  return {project: JSON.parse(JSON.stringify(A.validate(p))), chip: chip.id};
}

(async () => {
  const browser = await chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {});
  try {
    const page = await browser.newPage(), errors = [];
    page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(20000);
    await page.addInitScript(() => { if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})); });
    await page.goto(pathToFileURL(path.join(TREE, "app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    const {project: made, chip} = await page.evaluate(fixture);
    // As a project folder holds it: every host starts from the same design.
    const first = path.join(temp, "first", "Hosts.waffle");
    write(first, made);
    const draft = read(first), of = (p, id) => p.documents.find(d => d.id === id), item = (p, doc, id) => of(p, doc).items.find(i => i.id === id);
    const drops = of(draft, "board").items.filter(i => i.teardropTrack), track = drops[0].teardropTrack;
    assert.ok(drops.length > 3 && item(draft, "board", track), "the board has teardrops");
    const overrides = ["drc", "erc", "bom", "variants", "outputs", "dfm"].map(check => ({check, reason: "test"}));
    const released = mcp(draft, [["run_command", {command: "release_revision", args: {overrides}, mode: "write"}]]);
    assert.ok(released.answers[0].ok, released.answers[0].text);
    saved.set(released.design, released.dir);

    // Each edit: what it does (raw, to the design alone; it runs in the page and here), the MCP operation for it, and the
    // design it must leave (expected, from the design it was made on), or refused: the reason it must be given.
    const EDITS = [
      {name: "delete a track under teardrops", doc: "board", script: `tx.remove(${JSON.stringify(track)})`, raw: `const d = doc("board"); d.items.splice(d.items.findIndex(i => i.id === ${JSON.stringify(track)}), 1);`,
        operation: ["delete_items", {document_id: "board", ids: [track], mode: "write"}],
        expected(p) { const d = of(p, "board"); d.items = d.items.filter(i => i.id !== track && i.teardropTrack !== track); }},
      {name: "move a part with an attached dimension", doc: "board", script: `tx.move("solo", 3, 0)`, raw: `item("board", "solo").x += 3;`,
        operation: ["move_component", {component: "R90", dx: 3, dy: 0, mode: "write"}],
        expected(p) { item(p, "board", "solo").x += 3; const dim = item(p, "board", "dim"); dim.points[1][0] += 3; dim.dimension.anchor[1][0] += 3; }},
      {name: "edit a channel's Master", doc: "amps", script: `tx.update("a1", {value: "22k"})`, raw: `item("amps", "a1").value = "22k";`,
        operation: ["run_command", {command: "edit_components", args: {document_id: "amps", changes: [{designator: "R71_CH1", value: "22k"}]}, mode: "write"}],
        expected(p) { item(p, "amps", "a1").value = item(p, "amps", "a2").value = "22k"; }},
      {name: "take the last part of a generic definition", doc: "lone", script: `tx.remove(${JSON.stringify(chip)})`, raw: `doc("lone").items.length = 0;`,
        operation: ["delete_items", {document_id: "lone", ids: [chip], mode: "write"}],
        expected(p) { const def = item(p, "lone", chip).def; of(p, "lone").items = []; p.library = p.library.filter(d => d.id !== def); }},
      {name: "delete a locked object", doc: "board", script: `tx.remove("locked")`, raw: `const d = doc("board"); d.items.splice(d.items.findIndex(i => i.id === "locked"), 1);`,
        operation: ["delete_items", {document_id: "board", ids: ["locked"], mode: "write"}], refused: /lock/i,
        reviewed(p) { const d = of(p, "board"); d.items = d.items.filter(i => i.id !== "locked"); }},
      {name: "edit a released revision", from: released.design, doc: "board", script: `tx.move("solo", 3, 0)`, raw: `item("board", "solo").x += 3;`,
        operation: ["move_component", {component: "R90", dx: 3, dy: 0, mode: "write"}], refused: /released|read-only/i},
      {name: "throw half way", doc: "amps", script: `tx.update("a1", {value: "22k"}); tx.update("nothing", {value: "1k"})`, raw: `item("amps", "a1").value = "22k"; throw Error("half way");`,
        operation: ["run_command", {command: "edit_components", args: {document_id: "amps", changes: [{designator: "R71_CH1", value: "22k"}, {designator: "R999", value: "1k"}]}, mode: "write"}],
        broken: ops => [...ops, {...ops.at(-1), before: "a value nobody has", after: "1k"}], refused: /./}
    ];

    // ---- The hosts: each makes the edit on the design and returns {said, design}
    const raw = e => `const doc = id => p.documents.find(d => d.id === id), item = (d, id) => doc(d).items.find(i => i.id === id); ${e.raw}`;
    const inEditor = run => async (e, design) => page.evaluate(run, {design, doc: e.doc, raw: raw(e), script: e.script, ops: e.ops});
    const open = `async ({design, doc}) => { const h = WaffleNavHost; await WaffleLazy.need("WaffleUndoStore"); await h.openProject(JSON.parse(JSON.stringify(design)), {copy: true, dirty: false}); await h.selectDocument(doc); }`;
    await page.evaluate(`globalThis.__open = ${open}; globalThis.__out = said => ({said: String(said ?? ""), steps: WaffleNavHost.undoSteps().history.length, design: JSON.parse(JSON.stringify(WaffleNavHost.project()))});`);
    const HOSTS = {
      "the editor": inEditor(async a => {
        await __open(a);
        const h = WaffleNavHost, p = h.project(), change = new Function("p", a.raw);
        let said;
        try { said = h.edit(() => change(p), "Edit") === false ? "refused" : ""; } catch (error) { said = error.message; }
        if (h.project() !== p) said += " (another project object)";
        return __out(said);
      }),
      "a script in the editor": inEditor(async a => {
        await __open(a); await WaffleLazy.need("WaffleExtensions");
        const r = await WaffleExtensions.runScript(`return (await api.transaction("Edit", tx => { ${a.script}; })).applied;`, {write: true, timeoutMs: 15000});
        return __out(!r.ok ? r.error?.message : r.value ? "" : "refused");
      }),
      "a proposal reviewed in the editor": inEditor(async a => {
        await __open(a); await WaffleLazy.need(["WaffleAI", "WaffleRevisionStore"]);
        const h = WaffleNavHost, p = h.project();
        const proposal = {format: "atrium-ai", version: 2, project: p.name, source_sha256: null, document_ids: p.documents.map(d => d.id).sort(), tool: "test", summary: null, ops: a.ops};
        let said;
        try { said = WaffleProposal.applyReviewed(p, proposal, {validate: Waffle.validate, currentProject: h.project, edit: (...x) => h.edit(...x)}) ? "" : "refused"; } catch (error) { said = error.message; }
        return __out(said);
      }),
      "an MCP operation": (e, design) => { const r = mcp(design, [e.operation]); return {said: r.answers[0].ok ? "" : r.answers[0].text, design: r.design, answer: r.answers[0].value}; },
      "MCP run_script": (e, design) => { const r = mcp(design, [["run_script", {code: `return (await api.transaction("Edit", tx => { ${e.script}; })).applied;`, mode: "write"}]]), [a] = r.answers; return {said: !a.ok ? a.text : a.value.changes ? "" : a.text, design: r.design}; },
      "an extension MCP runs": (e, design) => { const r = extension(design, e.script); return {said: r.answers[0].ok ? "" : r.answers[0].text, design: r.design, answer: r.answers[0].value}; },
      "a proposal file MCP applies": (e, design) => {
        const hash = f => require("node:crypto").createHash("sha256").update(fs.readFileSync(f)).digest("hex");
        const file = dir => path.join(dir, "edit.waffle-ai"), base = dir => JSON.parse(py("from pathlib import Path\nimport native_sample\nfrom server import Server\n" +
          "s=Server(Path(sys.argv[2]));s.saved_bytes(require=True);print(json.dumps([s.digest,s.folder.proposal_base()]));s.close()", [path.join(dir, "Hosts.waffle")]));
        const r = mcp(design, [
          dir => { const [source, format2_base] = base(dir); fs.writeFileSync(file(dir), JSON.stringify({format: "atrium-ai", version: 2, project: design.name, source_sha256: source, document_ids: design.documents.map(d => d.id).sort(), tool: "test", summary: null, format2_base, ops: e.ops})); return ["apply_proposal", {file: "edit.waffle-ai", mode: "write", proposal_sha256: hash(file(dir)), source_sha256: source}]; }
        ]);
        return {said: r.answers[0].ok ? "" : r.answers[0].text, design: r.design};
      }
    };

    // ---- As data: whatever order the keys and the objects are in. (An order the drawing follows has its own suites.)
    const plain = v => Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => [k, plain(v[k])])) : typeof v === "number" ? +v.toFixed(9) : v;
    const byId = list => Object.fromEntries(list.map(i => [i.id, plain(i)]));
    const data = p => ({documents: Object.fromEntries(p.documents.map(({items, ...d}) => [d.id, {...plain(d), items: byId(items)}])), library: byId(p.library)});
    const faults = [], only = process.argv.includes("--only") && process.argv[process.argv.indexOf("--only") + 1];
    for (const e of EDITS) {
      if (only && !e.name.includes(only)) continue;
      const design = e.from || draft;
      // The proposal has the edit alone: what follows it is for the host to bring along.
      e.ops = await page.evaluate(({design, raw}) => { const p = JSON.parse(JSON.stringify(design)); try { new Function("p", raw)(p); } catch { /* half way */ } return WaffleProposal.diff(design, p); }, {design, raw: raw(e)});
      if (e.broken) e.ops = e.broken(e.ops);
      for (const [name, host] of Object.entries(HOSTS)) {
        // (A reviewed proposal showed each object it changes, so it may change a locked one: Waffle.locks "checked".)
        const reviewed = name.includes("proposal") && e.reviewed, refused = !reviewed && e.refused, expected = clone(design);
        (reviewed || e.expected)?.(expected);
        const r = await host(e, design);
        try {
          assert.deepEqual(data(r.design), data(expected));
          if (refused) assert.match(r.said, r.said === "refused" ? /refused/ : refused, "says why"); else assert.equal(r.said, "", "is made");
          if (r.steps !== undefined) assert.equal(r.steps, refused ? 0 : 1, "undo steps");
          console.log("ok - " + e.name + ": " + name);
        } catch (error) { faults.push(e.name); console.log("FAIL - " + e.name + ": " + name + "\n    " + error.message.split("\n").slice(0, 24).join("\n    ") + "\n    said: " + r.said.slice(0, 300)); }
      }
    }
    // ---- The editor alone: an edit and what followed it are one step, and a change that was made elsewhere is settled there.
    const alone = async (name, run) => { if (!only || name.includes(only)) try { await run(); console.log("ok - " + name); } catch (error) { faults.push(name); console.log("FAIL - " + name + "\n    " + error.message.split("\n").slice(0, 24).join("\n    ")); } };
    const now = () => page.evaluate(() => __out()), act = action => page.evaluate(a => WaffleNavHost.act(a), action);
    await alone("undo and redo take an edit and what followed it", async () => {
      for (const e of EDITS.filter(e => e.expected && !e.from)) {
        const expected = clone(draft); e.expected(expected);
        await HOSTS["the editor"](e, draft);
        await act("undo"); assert.deepEqual(data((await now()).design), data(draft), "undone: " + e.name);
        await act("redo"); assert.deepEqual(data((await now()).design), data(expected), "made again: " + e.name);
      }
    });
    await alone("a deleted object's id is not taken over by another object that comes to have it", async () => {
      const e = EDITS[0], again = await page.evaluate(async ({design, track}) => {
        await __open({design, doc: "board"});
        const h = WaffleNavHost, d = h.doc(), gone = d.items.find(i => i.id === track);
        h.edit(() => { d.items.splice(d.items.indexOf(gone), 1); }, "Delete");
        const other = {...JSON.parse(JSON.stringify(gone)), width: 9};
        h.edit(() => { d.items.push(other); }, "Add");
        return {apart: other !== gone, width: gone.width, teardrops: d.items.filter(i => i.teardropTrack === track).length};
      }, {design: draft, track: e.operation[1].ids[0]});
      assert.notEqual(again.width, 9); assert.ok(again.apart);
      await act("undo"); await act("undo");
      assert.deepEqual(data((await now()).design), data(draft));
    });
    await alone("a collaborator's change moves only the dimensions that stand on it, and is no step here", async () => {
      const [gone, moved] = EDITS, expected = clone(draft), d = of(expected, "board"), track = gone.operation[1].ids[0];
      moved.expected(expected);
      d.items = d.items.filter(i => i.id !== track); // its teardrops go in the change of whoever deleted it
      const r = await page.evaluate(async ({design, track}) => {
        await __open({design, doc: "board"});
        const h = WaffleNavHost, d = h.doc(), solo = d.items.find(i => i.id === "solo");
        h.derive(() => { solo.x += 3; d.items.splice(d.items.findIndex(i => i.id === track), 1); }, {touched: [{doc: d, items: d.items, fields: true}], persistDerived: true});
        return __out();
      }, {design: draft, track});
      assert.deepEqual(data(r.design), data(expected)); assert.equal(r.steps, 0);
    });
    // ---- A part on a definition of its own, flipped: the definition it has on the other side names the first one.
    const flips = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleGenericPartsUI");
      const p = Waffle.project("Flip"), sheet = p.documents.find(d => d.kind === "schematic"), {part} = WaffleGenericParts.place(p, sheet, [20.32, 20.32], {family: "resistor", package: "0603", parameters: {}});
      sheet.items = []; p.library = p.library.filter(d => d.id === part.def);
      const at = (id, x) => ({id, kind: "part", def: part.def, ref: "R" + id, value: "1k", x, y: 20, angle: 0, layer: "Top", pinNets: {}}), of = parts => { const q = JSON.parse(JSON.stringify(p)); q.documents.find(d => d.kind === "pcb").items = parts; q.documents.find(d => d.kind === "pcb").id = "board"; return Waffle.validate(q); };
      return {def: part.def, one: of([at("a", 20)]), two: of([at("a", 20), at("b", 40)])};
    });
    const flipped = (p, id) => { const lib = p.library, part = of(p, "board").items.find(i => i.id === id), def = lib.find(d => d.id === part.def); assert.ok(def, "the part has its definition"); assert.ok(!def.mirrorOf || lib.some(d => d.id === def.mirrorOf), "and that the one it mirrors"); return !!def.mirrorOf; };
    const byDrag = async id => {
      const place = await page.evaluate(id => { const h = WaffleNavHost; h.zoomTo([0, 0, 60, 40]); const i = h.doc().items.find(i => i.id === id), r = h.canvas().getBoundingClientRect(), [x, y] = h.view().worldToScreen([i.x, i.y]); return [x + r.left, y + r.top]; }, id);
      await page.mouse.move(...place); await page.mouse.down(); await page.mouse.move(place[0] + 20, place[1] + 10, {steps: 3}); await page.keyboard.press("l"); await page.mouse.move(place[0] + 40, place[1] + 10, {steps: 3}); await page.mouse.up();
    };
    const byCommand = id => page.evaluate(id => { const h = WaffleNavHost; h.select([id]); h.act("flip-side"); }, id);
    for (const [way, flip] of [["in a drag", byDrag], ["by the command", byCommand]]) for (const [parts, design] of [["the only part", flips.one], ["one of two parts", flips.two]]) await alone(parts + " of a generic definition flipped " + way, async () => {
      await page.evaluate(`__open(${JSON.stringify({design, doc: "board"})})`); await page.waitForTimeout(300);
      const start = data((await now()).design), after = async (steps, side) => { await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n, steps); const {design: p} = await now(); assert.equal(flipped(p, "a"), side); return p; };
      await flip("a"); const other = await after(1, true); assert.equal(other.library.length, 2);
      await flip("a"); const back = await after(2, false); assert.equal(item(back, "board", "a").def, flips.def, "back on its own definition");
      await act("undo"); assert.deepEqual(data(await after(1, true)), data(other)); await act("undo"); assert.deepEqual(data((await now()).design), start);
      await act("redo"); assert.deepEqual(data(await after(1, true)), data(other));
      await page.evaluate(() => { WaffleNavHost.select(["a"]); WaffleNavHost.act("delete"); });
      assert.deepEqual((await now()).design.library.map(d => d.id).includes(flips.def), design === flips.two, "both leave with the last part");
      if (design === flips.one) assert.deepEqual((await now()).design.library, []);
    });
    await alone("a part of a generic definition flipped by MCP", async () => {
      const turn = ["run_command", {command: "flip_side", args: {document_id: "board", ids: ["a"]}, mode: "write"}];
      const one = mcp(flips.one, [turn]); assert.ok(one.answers[0].ok, one.answers[0].text); assert.ok(flipped(one.design, "a"));
      const two = mcp(flips.one, [turn, turn]); assert.ok(!flipped(two.design, "a")); assert.equal(item(two.design, "board", "a").def, flips.def);
      assert.deepEqual(mcp(flips.one, [turn, ["delete_items", {document_id: "board", ids: ["a"], mode: "write"}]]).design.library, []);
    });
    assert.deepEqual(errors, []);
    assert.equal(faults.length, 0, faults.length + " of " + EDITS.length * Object.keys(HOSTS).length + " differ, or the editor alone: " + faults.join(", "));
    console.log("PASS commit-hosts: " + EDITS.length + " edits, " + Object.keys(HOSTS).length + " hosts, one result");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
