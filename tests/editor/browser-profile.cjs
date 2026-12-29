"use strict";
// The profiler (scripts/profile.cjs) on the real editor: it finds a slow function and says which edit it held up,
// names an action that does not end, counts lost and cancelled work, and says nothing of the project. Counts only.
// Needs Chrome or Chromium: CHROME=path node tests/editor/browser-profile.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), {spawnSync} = require("node:child_process");
const {profiler, editor} = require("../../scripts/profile.cjs"), {readTrace, isTask} = require("../../scripts/ci/interaction_trace.cjs");
require("../support/async-suite.cjs")(async () => {
  const {page, errors, close} = await editor("sample"), keep = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-profile-test-"));
  try {
    // A project whose names cannot be missed: its own, its documents', nets, designators and ids.
    const names = await page.evaluate(async () => {
      const text = JSON.stringify(WaffleParts.example()), project = JSON.parse(text), names = ["ZEBRA_PROJECT"];
      const rename = (o, field, name) => { if (typeof o[field] === "string" && o[field]) { o[field] = name; names.push(name); } };
      project.name = names[0];
      const nets = new Map(), net = name => nets.get(name) || nets.set(name, "ZEBRA_NET_" + nets.size).get(name);
      project.documents.forEach((d, i) => {
        rename(d, "name", "ZEBRA_DOCUMENT_" + i); names.push(d.id);
        for (const item of d.items) {
          names.push(item.id);
          if (item.net) item.net = net(item.net);
          for (const pin in item.pinNets || {}) if (item.pinNets[pin]) item.pinNets[pin] = net(item.pinNets[pin]);
        }
      });
      await WaffleNavHost.replaceProject(project, {force: true});
      WaffleNavHost.selectDocument(project.documents.find(d => d.kind === "pcb").id);
      const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part");
      H.edit(() => { part.x += 1; }, "Move", [part]);
      return [...names, ...nets.values(), "Profile.waffle"].filter(name => name.length > 2);
    });
    assert.deepEqual(await page.evaluate(() => [typeof WafflePerformanceDiagnostics, typeof WaffleTrace === "object" ? WaffleTrace.spans().length : 0]), ["undefined", 0], "nobody records: an edit loads no recorder and keeps no spans");
    const p = await profiler(page, {keep, most: 30000}), runs = [];
    const run = async (...a) => { const r = await p.run(...a); runs.push(r); return r; };
    const act = id => run(id, id => WaffleNavHost.act(id), id);
    await run("settle", () => {});

    { // One edit is one tree: its check, that check's request and the frame that shows it.
      const move = await run("move", () => { const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part"); H.edit(() => { part.x += 1; }, "Move", [part]); });
      assert.deepEqual(["editor edit", "drc check", "pcb draw"].map(what => move.count(what) > 0), [true, true, true], move.text);
      assert.equal(move.count("editor edit"), 1, move.text);
      const up = id => move.spans.find(s => s.id === id), root = s => up(s.parent) ? root(up(s.parent)) : s;
      const check = move.spans.find(s => s.type === "check" && s.name === "drc"), request = move.spans.find(s => s.type === "request" && s.owner === "drc");
      assert.deepEqual([check, request, move.spans.find(s => s.type === "draw")].map(s => root(s).type), ["edit", "edit", "edit"], move.text);
      assert.equal(request.parent, check.id, move.text);
      assert.deepEqual(["drc check drc", "drc check drc-shorts", "erc check erc", "insights check insights", "erc check cross"].map(what => move.count(what)), [1, 1, 1, 1, 1], "one edit starts each check once: " + move.text);
      assert.deepEqual(move.open, []);
      assert.match(move.text, /^move\n/);
      // Sampling slows the workers down, so nobody samples them unasked.
      assert.deepEqual([move.workers, (await readTrace(move.file, e => /^Profile/.test(e.name))).length], [[], 0], move.text);
    }
    { // Copper that lands is an edit of its own, and stands under the edit it was solved for. It starts no design rule
      // check: the edit's own goes on with what depends on the copper, so one edit starts it once here too.
      await run("pour", () => {
        const H = WaffleNavHost, d = H.doc(), xs = d.outline.map(p => p[0]), ys = d.outline.map(p => p[1]), [a, b, c, e] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        const net = d.items.filter(i => i.kind === "part").flatMap(i => Object.values(i.pinNets || {})).find(Boolean);
        const pour = WafflePolygonPour.make([[a, b], [c, b], [c, e], [a, e]], {layer: "Top", net, pourIndex: 0, removeDeadCopper: false});
        H.edit(() => { d.items.push(pour); }, "Pour", [pour]);
      });
      const moved = await run("move by copper", () => { const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part"); H.edit(() => { part.x += 1; }, "Move", [part]); });
      const up = s => moved.spans.find(other => other.id === s?.parent), landed = moved.spans.find(s => s.type === "edit" && s.name === "pours");
      assert.deepEqual([landed, up(landed), up(up(landed))].map(s => s && [s.type, s.name]), [["edit", "pours"], ["check", "refill"], ["edit", ""]], moved.text);
      assert.deepEqual(["drc check drc", "drc check drc-shorts"].map(what => moved.count(what)), [1, 1], moved.text);
      const drc = moved.spans.filter(s => s.type === "check" && s.name.startsWith("drc")), asked = moved.spans.filter(s => s.type === "request" && s.owner === "drc");
      assert.deepEqual(drc.map(s => up(s)?.type), ["edit", "edit"], moved.text); assert.ok(!drc.some(s => up(s) === landed), moved.text);
      assert.ok(asked.length >= 1 && asked.length <= 2, "what does not depend on the copper, then what does: " + moved.text);
    }
    { // Two in one task: the check is for the edit, not for the command after it. And a frame that nobody asked for
      // by name, in the page's own time, does not take over the one that shows the edit.
      const both = await run("an edit and a command", () => {
        const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part");
        H.edit(() => { part.x -= 1; }, "Move", [part]); H.act("select-all");
      });
      const up = s => both.spans.find(o => o.id === s.parent), root = s => up(s) ? root(up(s)) : s;
      assert.equal(both.count("pcb command select-all"), 1, both.text);
      assert.deepEqual([...new Set(both.spans.filter(s => s.type === "check").map(s => root(s).type))], ["edit"], both.text);
      assert.deepEqual([...new Set(both.spans.filter(s => s.owner === "drc" && s.parent).map(s => root(s).type))], ["edit"], "what the frame's listeners do for the edit is the edit's: " + both.text);
      assert.ok(both.spans.some(s => s.owner === "drc" && s.type === "publish" && root(s).type === "edit"), both.text);
      const shown = await run("a frame", () => { WaffleDiagnostics.performance.begin("editor", "edit", "shown").run(() => WaffleNavHost.redraw()); WaffleNavHost.redraw(); });
      assert.equal(shown.spans.find(s => s.type === "draw").parent, shown.spans.find(s => s.name === "shown").id, shown.text);
    }
    { // A command that waits for its code still belongs to what asked for it.
      assert.equal(await page.evaluate(() => WaffleLazy.has(WaffleLazy.forAction("bom", "pcb"))), false, "the parts list is still to load");
      const waits = await run("a command that loads", () => WaffleNavHost.act("bom")), up = s => waits.spans.find(o => o.id === s.parent), root = s => up(s) ? root(up(s)) : s;
      assert.deepEqual(waits.spans.filter(s => ["compute", "build"].includes(s.type)).map(s => [s.type, root(s).name]), [["compute", "bom"], ["build", "bom"]], waits.text);
      await page.keyboard.press("Escape");
    }
    { // Time in which our code only waits is not its processor time.
      await page.route("**/app/slow-answer", route => setTimeout(() => route.fulfill({body: ""}), 900));
      await page.addScriptTag({content: `globalThis.waitForAnswer = function waitForAnswer() { const ask = new XMLHttpRequest(); ask.open("GET", "/app/slow-answer", false); ask.send(); };
//# sourceURL=http://127.0.0.1/app/waiting.js`});
      const waited = await run("a wait", () => { waitForAnswer(); });
      assert.deepEqual(waited.blocks(400), [], waited.text);
    }
    { // A slow function, far over the limit and over any other task, in what an edit makes happen.
      await page.addScriptTag({content: `globalThis.deliberatelySlow = function deliberatelySlow() { for (const end = performance.now() + 600; performance.now() < end;); };
WaffleNavHost.on("change", function slowListener() { if (globalThis.beSlow) { beSlow = false; deliberatelySlow(); } });
//# sourceURL=http://127.0.0.1/app/slow.js`});
      const slow = await run("slow edit", () => { globalThis.beSlow = true; const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part"); H.edit(() => { part.x -= 1; }, "Move", [part]); });
      const [worst] = slow.blocks(60);
      assert.match(worst?.path.at(-1) || "", /^deliberatelySlow slow\.js:1$/, slow.text);
      assert.match(worst.spans[0], /^editor edit \d+$/, slow.text);
      assert.match(slow.text, /\nblock at \d+: \d+ ms, processor \d+, our code \d+; editor edit \d+.*deliberatelySlow slow\.js:1(\n|$)/);
      assert.deepEqual(slow.blocks(60000), []);
      // The kept file is Chrome's, with our spans on the page's clock: the slow task lies within its edit.
      const events = await readTrace(slow.file), at = events.findIndex(e => e.name === "editor edit" && e.ph === "b"), begin = events[at];
      const end = events.find(e => e.ph === "e" && e.id2?.local === begin.id2.local), mark = events.find(e => e.name === "waffle.at");
      const task = events.filter(e => isTask(e) && e.pid === mark.pid && e.tid === mark.tid && e.ts >= mark.ts).sort((a, b) => b.dur - a.dur)[0];
      assert.ok(begin.pid === mark.pid && begin.ts >= task.ts - 1000 && end.ts <= task.ts + task.dur + 1000, JSON.stringify([begin, end, task]));
    }
    { // Work that is lost, sent again and then cancelled; and work a newer edit overtakes.
      const lost = await run("lost work", async () => {
        const J = await WaffleLazy.need("WaffleJobs");
        J.work({id: "add", owner: "test", compute: x => x + 1});
        J.kind({id: "test.sum", owner: "test", run: function* () { yield {work: "add", input: 1}; }});
        const a = J.start("test.sum", null); J.lost(a.id, a.request.id, "gone"); J.cancel(a.id);
        const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part"), overtaken = WaffleDiagnostics.performance.queue("library", "search");
        H.edit(() => { part.x += 1; }, "Move", [part]); overtaken.end("cancelled");
      });
      assert.equal(lost.count("test job test.sum"), 1);
      assert.match(lost.text, /\njob test\.sum \(test, user\), cancelled, \d+ ms\n {2}request add \(test\), cancelled, \d+ ms, lost 1\n/);
      assert.match(lost.text, /\nsearch \(library\), cancelled, \d+ ms\n/);
    }
    { // An action is over only when its last piece of work is, however quiet the page is until then.
      const late = await run("late work", () => { const search = WaffleDiagnostics.performance.queue("library", "search"); setTimeout(() => search.end("completed"), 1500); });
      assert.deepEqual(late.open, [], late.text); assert.match(late.text, /\nsearch \(library\), completed, \d+ ms/);
    }
    { // Nor while a check still waits for its delay.
      const armed = await run("a check with a delay", () => {
        const S = WaffleFollow, d = WaffleNavHost.doc();
        S.client({id: "late", owner: "drc", key: d => d.id, reads: () => null, docs: () => [d], due: () => !globalThis.lateRan, delay: () => 1500, start: () => { globalThis.lateRan = true; return null; }});
        S.plan("late");
      });
      assert.deepEqual(armed.open, []); assert.equal(await page.evaluate(() => globalThis.lateRan), true, armed.text);
    }
    { // An action that fails says so, one whose promise never settles is named, and the next one is not touched by either.
      const p = await profiler(page, {most: 1500});
      await assert.rejects(p.run("fails", () => { throw Error("no such part"); }), /no such part/);
      assert.equal(await page.evaluate(() => WaffleDiagnostics.performance), null, "the recording has ended");
      // (Collected, such a promise fails in Chrome.)
      const cdp = await page.context().newCDPSession(page), [never] = await Promise.all([p.run("never", () => new Promise(() => {})), page.waitForTimeout(700).then(() => cdp.send("HeapProfiler.collectGarbage"))]);
      runs.push(never);
      assert.deepEqual(never.open, ["the action itself"]); assert.match(never.text, /\nnot over after 1\.5 s, still open: the action itself$/);
      const {x, y, width, height} = await page.locator("canvas").first().boundingBox();
      const wheel = await p.play("wheel", async () => { await page.mouse.move(x + width / 2, y + height / 2); await page.mouse.wheel(0, 120); });
      assert.deepEqual(wheel.open, []); assert.ok(wheel.count("pcb draw") > 0, wheel.text);
    }
    { // An action that does not end is named when the time is up.
      const stuck = await (await profiler(page, {most: 1500})).run("stuck", () => { globalThis.stuckSpan = WaffleDiagnostics.performance.queue("library", "load"); });
      runs.push(stuck);
      assert.deepEqual(stuck.open, ["library load"]);
      assert.match(stuck.text, /\nnot over after 1\.5 s, still open: library load$/);
      assert.deepEqual((await run("after it", () => {})).open, [], "it is not in the next action");
    }
    for (const id of ["undo", "redo", "drc", "repour", "annotate", "save", "quick-open"]) await act(id);
    await page.keyboard.press("Escape");
    assert.ok(runs.some(r => r.count("workers request")), "requests to the design worker are in the trace");
    assert.deepEqual([await run("undo", () => {}), await run("undo", () => {})].map(r => path.basename(r.file)), ["undo-2.trace.json.gz", "undo-3.trace.json.gz"]);
    assert.ok(runs.some(r => r.count("history command undo")) && runs.some(r => r.count("save save")), "commands and the save are in the trace");
    // Nothing of the project: not in the spans, the tree, the rows or what the profiler says.
    names.push(await page.evaluate(() => WaffleNavHost.project().name)); // the save named it after its file
    const rows = await page.evaluate(() => JSON.stringify([WaffleTrace.rows(), WaffleDiagnostics.performanceSnapshot(), WaffleTrace.tree()]));
    for (const said of [rows, ...runs.map(r => r.text + JSON.stringify([r.spans, r.open]))]) for (const name of names) assert.ok(!said.includes(name), name + " is in the trace: " + said.slice(0, 2000));
    assert.deepEqual(errors, []);
    console.log("profiler: " + runs.length + " actions, a slow function, a stuck, a lost and a cancelled piece of work, and no name of the project OK");
    // The command line on a project folder: every action runs, and the folder it was given stays as it is.
    const root = path.join(__dirname, "../.."), project = path.join(keep, "ZEBRA_FOLDER");
    fs.cpSync(path.join(root, "tests/fixtures/cad-native/sample-sensor"), project, {recursive: true});
    const files = () => Object.fromEntries(fs.readdirSync(project, {recursive: true}).filter(f => fs.statSync(path.join(project, f)).isFile()).map(f => [f, fs.readFileSync(path.join(project, f), "hex")]));
    const before = files();
    const cli = (...args) => spawnSync(process.execPath, [path.join(root, "scripts/profile.cjs"), ...args], {encoding: "utf8", timeout: 200000});
    const refused = [cli("smaple", "move"), cli(project, "move"), cli("sample", "mvoe")];
    assert.deepEqual(refused.map(r => r.status), [1, 1, 1]);
    assert.match(refused[0].stderr, /^No board "smaple": /); assert.match(refused[1].stderr, /^No board /); assert.match(refused[2].stderr, /^No action "mvoe": open, move, /);
    const {status, stdout, stderr} = cli(path.join(project, "Project.waffle"), "open", "move", "delete", "undo", "drc", "repour", "save", "release", "--workers", "--keep", keep);
    assert.equal(status, 0, stdout + stderr);
    assert.deepEqual(stdout.match(/^# .*$/gm), ["open", "move", "delete", "undo", "drc", "repour", "save", "release"].map(name => "# " + name), stdout);
    assert.match(stdout, /\n {2}save \(save\), durable, /); assert.match(stdout, /\n *(build \(manufacturing\)|job release)/); assert.match(stdout, /\nworker of [\w.-]+\.js: /); assert.doesNotMatch(stdout, /still open/);
    assert.ok(!stdout.replaceAll(keep, "").includes("ZEBRA")); assert.deepEqual(files(), before);
  } finally { await close(); fs.rmSync(keep, {recursive: true, force: true}); }
});
