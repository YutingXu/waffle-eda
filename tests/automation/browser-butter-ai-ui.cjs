"use strict";
// Ask AI panel walk: flag off, no provider, approval required, opted out, access settings, keychain
// states, working and stopped, answered with citations that cross-probe, suggested change reviewed and
// applied as one Undo step, out of date, failed, activity and its retention, and the "/" palette entry.
// Then a local agent (a stub of the desktop host, no real program): some of its changes chosen, applied and undone from
// the keyboard's place, a question stopped at once, what marking a large net costs, at rest and
// while a part is dragged, and tags that keep off the writing of a sheet.
// node tests/automation/browser-butter-ai-ui.cjs [--shots OUTPUT_DIRECTORY]
const assert = require("node:assert/strict");
const path = require("node:path");
const H = require("./butter-intel-ui-shared.cjs");
const {waitUntil} = require("../support/page-checks.cjs");

const hosted = {
  "waffle-extension.json":JSON.stringify({id:"waffle.hosted-ai-example", name:"Hosted AI example", version:"1.0.0", apiVersion:1, main:"provider.js",
    permissions:["ai:provider", "network:provider.invalid"],
    contributes:{aiProviders:[{id:"hosted", label:"Hosted provider", entry:"provider.js", hosts:["provider.invalid"], auth:"bearer"}]}}),
  "provider.js":"module.exports.respond = async () => ({type:\"answer\", text:\"Offline.\"});"
};

async function walk(browser, profile, shots) {
  const shot = (page, name, locator = ".panel-ask") => H.shot(page, shots && path.join(shots, profile.name), name, locator);
  const {page, errors} = await H.openDemo(browser, profile, []);
  try {
    // Flag off: no command, no panel. (WaffleIntelUI itself is loaded for the graduated Links feature.)
    const off = await page.evaluate(() => ({command:!!WaffleKeymap.command("assist.ask-ai"),
      panel:!!document.querySelector(".intel-panel")}));
    assert.deepEqual(off, {command:false, panel:false});
    await page.evaluate(async () => {
      WafflePrefs.set("butter.query", true);
      WafflePrefs.set("butter.ai", true);
      await WaffleLazy.need("WaffleButterEditor");
    });
    await page.waitForFunction(() => WaffleKeymap.command("assist.ask-ai"));
    await page.evaluate(() => WaffleKeymap.command("assist.ask-ai").run());
    await page.locator(".panel-ask .ui-empty", {hasText:"No AI provider"}).waitFor();
    await shot(page, "1-no-provider");

    // Approval required: installed, provider permission withheld.
    await page.evaluate(async pkg => {
      await WaffleLazy.need("WaffleExtensions");
      const host = WaffleNavHost;
      WaffleExtensions.attach({project:host.project, documentId:host.currentId, revision:host.revision, selection:() => new Set(host.selection()), info:host.info},
        {consent:request => request.kind === "install" ? {"network:provider.invalid":true} : true});
      await WaffleExtensions.install(pkg);
      await WaffleExtensions.grant("waffle.hosted-ai-example", "ai:provider", false);
      await WaffleAskUI.refresh();
    }, hosted);
    await page.locator(".panel-ask .ui-notice", {hasText:"Approval required"}).waitFor();
    await shot(page, "2-approval-required");
    await page.evaluate(() => WaffleExtensions.uninstall("waffle.hosted-ai-example"));

    // Opted out: an approved provider, but this project has not allowed requests.
    await H.installProvider(page);
    await page.evaluate(() => WaffleAskUI.refresh());
    await page.locator(".panel-ask .ui-notice", {hasText:"Not shared with AI"}).waitFor();
    assert.equal(await page.locator(".intel-composer-input").isDisabled(), true, "the composer waits for consent");
    await shot(page, "3-opted-out");

    // Access: allow this project and the query tool. A hosted provider shows its keychain state.
    await page.locator(".panel-ask .ui-notice").getByRole("button", {name:"Allow…"}).click();
    await page.getByRole("switch", {name:"Allow AI requests for this project"}).check();
    await page.getByRole("checkbox", {name:"Design queries"}).check();
    await waitUntil(page, async () => (await WaffleButter.run("butter.ai.policy")).result.tools.includes("query"));
    await page.evaluate(async pkg => {
      let saved = false;
      globalThis.WaffleHost = Object.assign(globalThis.WaffleHost ?? {}, {async aiCredential(operation) {
        if (operation === "configure") saved = true;
        if (operation === "forget") saved = false;
        return {available:true, configured:saved, maxBytes:4096};
      }});
      WaffleExtensions.attach({project:WaffleNavHost.project, documentId:WaffleNavHost.currentId, revision:WaffleNavHost.revision,
        selection:() => new Set(WaffleNavHost.selection()), info:WaffleNavHost.info},
        {consent:request => request.kind === "install" ? {"ai:provider":true, "network:provider.invalid":true, "propose:edits":true} : true});
      await WaffleExtensions.install(pkg);
      await WaffleAskUI.refresh(true);
    }, hosted);
    await page.locator(".panel-ask .ui-row", {hasText:"Hosted provider"}).getByText("No key").waitFor();
    await shot(page, "4-access");
    await page.locator(".panel-ask .ui-row", {hasText:"Hosted provider"}).getByRole("button", {name:"Add key…"}).click();
    await page.locator(".panel-ask .ui-row", {hasText:"Hosted provider"}).getByText("Key in keychain").waitFor();
    await page.evaluate(() => WaffleExtensions.uninstall("waffle.hosted-ai-example"));
    await page.evaluate(() => { WaffleAskUI.setTab("ask"); return WaffleAskUI.refresh(); });

    // Working, then stopped.
    const input = page.locator(".intel-composer-input");
    await input.fill("Hold on while you look.");
    await input.press("Enter");
    await page.locator(".panel-ask .ui-status-line", {hasText:"Asking"}).waitFor();
    await shot(page, "5-working");
    await input.press("Escape");
    await page.locator(".panel-ask .ui-notice", {hasText:"Stopped"}).waitFor();

    // Answered with inline citations; a source cross-probes to the canvas.
    await input.fill("Which parts are on the board?");
    await input.press("Enter");
    await page.locator(".panel-ask .intel-answer").last().waitFor();
    await page.locator(".panel-ask .ui-turn[data-role=tool]").last().waitFor();
    await shot(page, "6-answered");
    const probed = await page.evaluate(async () => {
      const turn = WaffleAskUI.turns.at(-1), cited = turn.result.citations[0].evidence.row.id;
      document.querySelector(".panel-ask .intel-answer .ui-cite").click();
      await new Promise(r => setTimeout(r, 300));
      return {cited, selected:WaffleNavHost.selection()};
    });
    assert.deepEqual(probed.selected, [probed.cited], "a citation selects its source");

    // A suggested change: review shows before and after; apply is one Undo step.
    await page.evaluate(() => WaffleButterEditor.apply("butter.ai.set-policy", {allowed:true, tools:["query"], proposeEdits:true}));
    const part = await page.evaluate(() => { const p = WaffleNavHost.doc().items.find(i => i.kind === "part" && i.ref === "R1"); WaffleNavHost.select([p.id]); return {id:p.id, value:p.value}; });
    await page.evaluate(() => WaffleAskUI.refresh());
    await input.fill("Rename the value with its tolerance.");
    await input.press("Enter");
    await page.locator(".panel-ask .ui-section", {hasText:"Suggested change"}).waitFor();
    await shot(page, "7-suggested");
    await page.locator(".panel-ask").getByRole("button", {name:"Review…"}).click();
    const dialog = page.locator("dialog[open].intel-review-dialog");
    await dialog.waitFor();
    assert.match(await dialog.textContent(), /10k 1%/);
    await shot(page, "8-review", "dialog[open].intel-review-dialog");
    await dialog.getByRole("button", {name:"Apply change"}).click();
    await page.locator(".panel-ask .ui-notice", {hasText:"applied as one step"}).waitFor();
    assert.equal(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).value, part.id), "10k 1%");
    await shot(page, "9-applied");
    await page.locator(".panel-ask .ui-notice", {hasText:"applied as one step"}).getByRole("button", {name:"Undo"}).click();
    await page.locator(".panel-ask .ui-notice", {hasText:"Undone"}).waitFor();
    assert.equal(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).value, part.id), part.value);

    // A refused suggestion: the answer stays, with the reason.
    await input.fill("Move it.");
    await input.press("Enter");
    const refused = page.locator(".panel-ask .ui-section", {hasText:"Left out."});
    await refused.waitFor();
    assert.match(await refused.textContent(), /Suggested change.*The proposed value has the wrong type\./s);
    assert.match(await page.locator(".panel-ask").textContent(), /R1 sits better further left\./);
    assert.equal(await page.locator(".panel-ask .ui-notice", {hasText:"could not be sent"}).count(), 0);

    // An edit queued by the proposal's change event lands before the review dialog closes.
    await page.evaluate(id => WaffleNavHost.select([id]), part.id);
    await input.fill("Rename with tolerance again.");
    await input.press("Enter");
    await page.locator(".panel-ask").getByRole("button", {name:"Review…"}).click();
    await dialog.waitFor();
    await page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc();
      const off = h.on("change", () => {
        off();
        queueMicrotask(() => h.edit(() => { doc.name = "Later edit"; }, "Rename", [{doc, items:[], fields:["name"]}]));
      });
    });
    await dialog.getByRole("button", {name:"Apply change"}).click();
    await page.locator(".panel-ask .ui-notice", {hasText:"applied as one step"}).getByRole("button", {name:"Undo"}).click();
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Later edit", "suggestion Undo preserves the later edit");

    // Out of date: the selection changes while the provider works.
    await input.fill("Hold this one too.");
    await input.press("Enter");
    await page.locator(".panel-ask .ui-status-line", {hasText:"Asking"}).waitFor();
    await page.evaluate(() => WaffleNavHost.select([]));
    await page.locator(".panel-ask .ui-notice", {hasText:"changed while asking"}).waitFor({timeout:12000});
    await shot(page, "10-out-of-date");
    // Failed: the provider replies with something unusable.
    await input.fill("Fail please.");
    await input.press("Enter");
    await page.locator(".panel-ask .ui-notice", {hasText:"could not be used"}).waitFor();

    // Activity: redacted rows, failed attempts and the retention note; then full retention.
    await page.evaluate(() => WaffleAskUI.setTab("activity"));
    await page.locator(".panel-ask .ui-section", {hasText:"Recent requests"}).waitFor();
    assert.ok(await page.locator(".panel-ask .ui-badge", {hasText:"Out of date"}).count() > 0);
    await shot(page, "11-activity");
    await page.evaluate(async () => {
      const id = WaffleNavHost.project().id, rows = [];
      for (let i = 0; i < 40; i++) rows.push({provider:"waffle.local-ai-example:local", at:Date.now() - i * 60000, promptExcerpt:"Question " + (40 - i),
        promptCharacters:10, readTools:[{tool:"query", rows:3, fields:["id", "kind"]}], result:i % 7 ? "answered" : "provider_failed"});
      WaffleAIProvidersDesktop.local(id, "activity", rows.reverse());
      WaffleAskUI.setTab("activity");
    });
    await page.locator(".panel-ask .ui-section-note", {hasText:"Full"}).waitFor();
    await shot(page, "12-activity-full");
    await page.getByRole("button", {name:"Clear…"}).click();
    await page.locator("dialog[open]").getByRole("button", {name:"Clear"}).click();
    await page.locator(".panel-ask .ui-empty", {hasText:"No requests yet"}).waitFor();

    // The "/" palette offers Ask AI for free text; choosing it fills the composer without sending.
    const offered = await page.evaluate(() => WaffleIntelUI.paletteRows("How many vias are on the board?").map(r => r.label));
    assert.deepEqual(offered, ["Ask AI: How many vias are on the board?"]);
    await page.evaluate(() => WaffleIntelUI.paletteRows("How many vias are on the board?")[0].run());
    await page.waitForFunction(() => document.querySelector(".intel-composer-input")?.value);
    assert.equal(await input.inputValue(), "How many vias are on the board?");
    assert.equal(await page.evaluate(() => WaffleAskUI.turns.at(-1).prompt), "Fail please.", "opening from the palette sends nothing");

    // Flag off again removes the panel.
    await page.evaluate(() => WafflePrefs.set("butter.ai", false));
    await page.waitForFunction(() => !document.querySelector(".panel-ask") && !WaffleKeymap.command("assist.ask-ai"));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

// WaffleHost's agent calls: a question that starts with Change drafts `edits` over MCP, and Hold never ends.
function agentHost(edits) {
  const listeners = new Set(), replies = new Map(), emit = event => { for (const fn of listeners) fn(event); };
  const play = async (turnId, input) => {
    await new Promise(r => setTimeout(r, 0));
    if (input.includes("Hold")) return;
    for (const [n, args] of (input.includes("Change") ? edits : []).entries()) await new Promise(done => {
      replies.set("r" + n, done);
      emit({type:"mcp_request", turnId, requestId:"r" + n, message:{jsonrpc:"2.0", id:n, method:"tools/call", params:{name:"propose_edit", arguments:args}}});
    });
    emit({type:"stdout", turnId, text:JSON.stringify({type:"assistant", message:{content:[{type:"text", text:"Done."}]}}) + "\n"});
    emit({type:"exit", turnId, code:0, signal:null});
  };
  const tool = {path:"/bin/claude", resolvedPath:"/bin/claude", sha256:"0".repeat(64)};
  globalThis.WaffleHost = Object.assign(globalThis.WaffleHost ?? {}, {agentAvailable:true, agentList:async () => ({platform:"macos", tools:{"claude-code":tool}}),
    agentProbe:async () => [], agentChoose:async () => null, agentForget:async () => true, agentSend:async () => true, agentCancel:() => true,
    agentStart:async spec => { void play(spec.turnId, spec.stdinText); return {scratchDir:"/tmp/agent", mcpCommand:"/bin/waffle", mcpArgs:[]}; },
    agentMcpReply:(id, reply) => { replies.get(id)?.(reply); replies.delete(id); return true; },
    onAgentEvent:fn => { listeners.add(fn); return () => listeners.delete(fn); }});
}

async function agentWalk(browser, profile, shots) {
  const shot = (page, name) => H.shot(page, shots && path.join(shots, profile.name), name, "body");
  const {page, errors} = await H.openDemo(browser, profile, []);
  try {
    const edits = await page.evaluate(() => {
      const docs = WaffleNavHost.project().documents, board = docs.find(d => d.kind === "pcb"), sheet = docs.find(d => d.kind === "schematic");
      const part = doc => doc.items.find(i => i.kind === "part" && i.ref === "C1").id;
      return [{component_id:part(board), field:"value", value:"100 nF"}, {document_id:sheet.id, component_id:part(sheet), field:"value", value:"100 nF"},
        ...board.items.filter(i => i.kind === "track" && i.net === "VDD").slice(0, 3).map(i => ({item_id:i.id, field:"width", value:.6}))];
    });
    await page.evaluate(agentHost, edits);
    await page.evaluate(async () => { await WaffleLazy.need("WaffleAskUI"); await WaffleAskUI.open(); await WaffleAskUI.refresh(); });
    const view = page.locator('[data-tool-surface="agent"]'), input = view.locator("textarea"), change = view.locator(".agent-change"), bar = page.locator(".agent-preview-bar");
    const words = async at => (await at.textContent()).replaceAll("\u00a0", " "); // a value and its unit have a no-break space
    const status = () => page.evaluate(() => WaffleAskUI.turns.at(-1)?.status), focused = () => words(page.locator("*:focus"));
    const primaries = () => view.locator("[data-variant=primary]").allTextContents();

    // Every place that names the changes names the chosen ones, and what was applied.
    await input.fill("Change them.");
    await input.press("Enter");
    await change.waitFor();
    assert.equal(await words(change.locator(".ui-section-title")), "C1 to 100 nF, 3 VDD tracks to 0.60 mm");
    await change.locator(".agent-change-row", {hasText:"VDD track"}).first().locator("input").uncheck();
    await change.locator(".agent-change-row", {hasText:"C1"}).last().locator("input").uncheck();
    const some = "C1 to 100 nF, 2 VDD tracks to 0.60 mm in Sensor board";
    assert.equal(await words(change.locator(".ui-section-title")), some);
    if (await bar.count()) {
      assert.match(await words(bar), new RegExp("Preview of 3 of 5 changes\\. " + some));
      assert.deepEqual(await bar.getByRole("button").allTextContents(), ["Review…", "Apply 3 changes", ""], "the canvas offers the review too");
    }
    await shot(page, "13-some-chosen");
    // One next step: what is typed, else the changes that wait.
    assert.deepEqual(await primaries(), ["Apply 3 changes"]);
    await input.fill("And then?");
    assert.deepEqual(await primaries(), ["Ask"]);
    await input.fill("");
    // With nothing chosen there is nothing to say how many of, and no accent.
    const ticked = await change.locator(".agent-change-row input:checked").elementHandles(), apply = change.locator(".agent-apply");
    for (const box of ticked) await box.uncheck();
    assert.deepEqual([await apply.textContent(), await apply.isDisabled(), await primaries()], ["Apply", true, []]);
    for (const box of ticked) await box.check();
    assert.deepEqual(await primaries(), ["Apply 3 changes"]);

    // Apply hands the focus to its Undo, and Undo to what it left.
    await change.getByRole("button", {name:"Apply 3 changes"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    assert.equal(await words(change.locator("summary")), some, "the receipt names what was applied");
    assert.equal(await focused(), "Undo");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "undone");
    assert.equal(await focused(), some);

    // Each question keeps what it shared and its mode. A double click on Ask is one question, and Stop never waits.
    const hold = async () => { await input.fill("Hold on."); const b = await view.getByRole("button", {name:"Ask", exact:true}).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    await page.mouse.dblclick(...await hold());
    assert.equal(await status(), "working", "the second click of a double click is not a Stop");
    assert.match(await view.locator(".ui-exchange").last().textContent(), /Shared with Claude Code: Sensor board, Review mode/);
    await view.getByRole("button", {name:"Stop"}).click();
    assert.equal(await status(), "failed");
    const [x, y] = await hold();
    const first = await page.evaluate(([x, y]) => {
      const press = () => document.elementFromPoint(x, y).closest("button").dispatchEvent(new MouseEvent("click", {bubbles:true, detail:1}));
      press();
      const asked = WaffleAskUI.turns.at(-1).status;
      press();
      return [asked, WaffleAskUI.turns.at(-1).status];
    }, [x, y]);
    assert.deepEqual(first, ["working", "failed"], "Stop works at once");

    // A net is marked in as many canvas passes for 1500 tracks as for 100.
    const passes = await page.evaluate(() => {
      const target = WaffleNavHost.canvas(), canvas = Object.assign(document.createElement("canvas"), {width:target.width, height:target.height}), ctx = canvas.getContext("2d");
      return [100, 1500].map(n => {
        const at = i => [i % 50, Math.floor(i / 50)], items = Array.from({length:n}, (_, i) => [
          {id:"t" + i, kind:"track", net:"GND", layer:"F.Cu", width:.2, points:[at(i), [at(i)[0] + .8, at(i)[1] + .4]]},
          {id:"v" + i, kind:"via", net:"GND", x:at(i)[0], y:at(i)[1], diameter:.6, drill:.3}]).flat();
        const doc = {...WaffleNavHost.doc(), id:"net-" + n, items}, proto = CanvasRenderingContext2D.prototype, names = ["stroke", "fill", "drawImage", "clearRect"];
        const real = names.map(name => proto[name]);
        let count = 0;
        names.forEach((name, i) => { proto[name] = function (...args) { count++; return real[i].apply(this, args); }; });
        try {
          ctx.setTransform(10, 0, 0, 10, 100, 100);
          WaffleAgentOverlay.point({docId:doc.id, net:"GND"});
          WaffleAgentOverlay.paint(ctx, {scale:10, dpr:1, worldToScreen:q => [q[0] * 10 + 100, q[1] * 10 + 100]}, doc);
        } finally { names.forEach((name, i) => { proto[name] = real[i]; }); WaffleAgentOverlay.point(null); }
        return count;
      });
    });
    assert.ok(passes[0] > 0 && passes[0] < 20, "the net is marked, in " + passes[0] + " passes");
    assert.equal(passes[1], passes[0]);

    // The drawing is read once for each document. What a drag holds is read again for each paint, and nothing else is; the
    // marks are the ones that a new reading of the whole board gives.
    const at = await page.evaluate(async () => {
      const h = WaffleNavHost, doc = h.project().documents.find(d => d.kind === "pcb");
      await h.selectDocument(doc.id);
      const add = Array.from({length:40}, (_, k) => doc.items.filter(i => ["part", "track", "via"].includes(i.kind)).map(i => ({...structuredClone(i), id:i.id + "_" + k, ...(i.ref && {ref:i.ref + "_" + k}),
        ...(i.x != null && {y:i.y + 30 * (k + 1)}), ...(i.points && {points:i.points.map(q => [q[0], q[1] + 30 * (k + 1)])})}))).flat();
      h.edit(() => { doc.items.push(...add); }, "Add", [{doc, items:add.map(i => i.id), fields:[]}]);
      const part = doc.items.find(i => i.ref === "C2"), r = h.canvas().getBoundingClientRect();
      h.zoomTo([part.x - 15, part.y - 15, part.x + 15, part.y + 15]);
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const q = h.view().worldToScreen([part.x, part.y]);
      return [r.left + q[0], r.top + q[1]];
    });
    const reading = () => page.evaluate(() => {
      const h = WaffleNavHost, board = h.doc(), sheet = h.project().documents.find(d => d.kind === "schematic"), N = WaffleNavCommon, S = WaffleSchAppearance, {itemBox} = N, {labelBox} = S;
      const part = board.items.find(i => i.ref === "C2"), change = {op:"set", target:"item", document:sheet.id, id:sheet.items.find(i => i.ref === "C2").id, path:["value"], after:"1 nF"};
      const canvas = Object.assign(document.createElement("canvas"), {width:900, height:900}), ctx = canvas.getContext("2d", {willReadFrequently:true}), s = 20;
      const paint = doc => {
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, 900, 900);
        const [x, y] = [450 - part.x * s, 450 - part.y * s];
        ctx.setTransform(s, 0, 0, s, x, y);
        WaffleAgentOverlay.paint(ctx, {scale:s, dpr:1, worldToScreen:q => [q[0] * s + x, q[1] * s + y]}, doc);
        return ctx.getImageData(0, 0, 900, 900).data;
      };
      let count = 0;
      // Every part, via and pad of a board is measured with the one, and every label of a sheet with the other.
      N.itemBox = function (doc, ...args) { if (doc.kind === "pcb") count++; return itemBox.call(this, doc, ...args); };
      S.labelBox = function (...args) { count++; return labelBox.apply(this, args); };
      WaffleAgentOverlay.setInspectionHalo({docId:board.id, net:"VDD", label:"VDD"});
      WaffleAgentOverlay.setProposalPreview({ops:[change]}, null, {tags:["100 → 1 nF"]});
      try {
        paint(board); paint(sheet);
        count = 0;
        for (let i = 0; i < 5; i++) { paint(board); paint(sheet); }
        const again = count, marks = paint(board), whole = paint({...board});   // a copy of the document has not been read
        let differs = 0;
        for (let i = 0; i < marks.length; i++) if (marks[i] !== whole[i]) differs++;
        return {again, differs, marked:marks.some(v => v), held:!!h.drag()?.before, items:board.items.length};
      } finally { N.itemBox = itemBox; S.labelBox = labelBox; WaffleAgentOverlay.clearInspectionHalo(); WaffleAgentOverlay.clearProposalPreview(); }
    });
    const rest = await reading();
    assert.deepEqual({...rest, items:0}, {again:0, differs:0, marked:true, held:false, items:0});
    await page.mouse.move(...at);
    await page.mouse.down();
    await page.mouse.move(at[0] + 30, at[1] + 40, {steps:4});
    const dragged = await reading();
    await shot(page, "14-dragged");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.ok(dragged.held && dragged.marked && rest.items > 800);
    assert.ok(dragged.again > 0 && dragged.again <= 5 * 2, "a drag reads what it holds, not the board: " + dragged.again);
    assert.equal(dragged.differs, 0);
    // The same with the whole board in the hand: the net keeps its line.
    await page.evaluate(() => { const h = WaffleNavHost; h.select(h.doc().items.map(i => i.id)); });
    await page.mouse.move(...at);
    await page.mouse.down();
    await page.mouse.move(at[0] + 30, at[1] + 40, {steps:4});
    const all = await reading();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.ok(all.held && all.marked && all.again > 800);
    assert.equal(all.differs, 0);

    // A changed part has its tag at every zoom, also a lying one, whose name and value stand over the middle of its sides.
    // No tag lies on the writing of a sheet, nor does its stem cross it.
    for (const [ref, after, tag] of [["C1", "100 nF", "10 → 100 nF"], ["R2", "220 Ω", "100 → 220 Ω"]]) {
      const covered = await page.evaluate(async ([ref, after, tag]) => {
        await WaffleLazy.need("WaffleSchFields");
        const h = WaffleNavHost, doc = h.project().documents.find(d => d.kind === "schematic"), defs = h.defs(), part = doc.items.find(i => i.ref === ref);
        const words = doc.items.flatMap(i => i.kind === "part" ? WaffleSchFields.list(i, defs.get(i.def), WaffleCanvas.referencePositions(i, defs.get(i.def), "schematic"), doc).map(f => [f.text, Waffle.bounds(WaffleSchFields.quad(f))])
          : i.kind === "netlabel" ? [[i.text, WaffleSchAppearance.labelBox(i, doc)]] : []);
        const ctx = Object.assign(document.createElement("canvas"), {width:900, height:900}).getContext("2d"), P = CanvasRenderingContext2D.prototype, {fillText, moveTo, lineTo} = P, bad = [];
        let boxes = [], from = null, tagged = false;
        WaffleAgentOverlay.setProposalPreview({ops:[{op:"set", target:"item", document:doc.id, id:part.id, path:["value"], before:part.value, after}]}, null, {tags:[tag]});
        P.fillText = function (text, ...rest) { const m = this.getTransform(); tagged = true; boxes.push([m.e, m.f, m.e + this.measureText(text).width + 14, m.f + 18]); return fillText.call(this, text, ...rest); };
        P.moveTo = function (x, y) { from = [x, y]; return moveTo.call(this, x, y); };
        P.lineTo = function (x, y) { if (this === ctx && this.getTransform().a === 1) boxes.push([Math.min(from[0], x), Math.min(from[1], y), Math.max(from[0], x), Math.max(from[1], y)]); return lineTo.call(this, x, y); };
        try {
          for (let s = 2; s < 40; s *= 1.06) {
            boxes = []; tagged = false;
            const [x, y] = [450 - part.x * s, 450 - part.y * s];
            ctx.setTransform(s, 0, 0, s, x, y);
            WaffleAgentOverlay.paint(ctx, {scale:s, dpr:1, worldToScreen:q => [q[0] * s + x, q[1] * s + y]}, doc);
            if (!tagged) bad.push("no tag at " + s.toFixed(1));
            for (const [l, t, r, b] of boxes) for (const [text, w] of words)
              if (Math.min(r, w[2] * s + x) - Math.max(l, w[0] * s + x) > 0 && Math.min(b, w[3] * s + y) - Math.max(t, w[1] * s + y) > 0) bad.push(text + " at " + s.toFixed(1));
          }
        } finally { Object.assign(P, {fillText, moveTo, lineTo}); WaffleAgentOverlay.clearProposalPreview(); }
        return bad;
      }, [ref, after, tag]);
      assert.deepEqual(covered, [], ref);
    }
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

H.runWalk(async (...args) => { await walk(...args); await agentWalk(...args); }, "SKIP Ask AI panel walk: Playwright Core unavailable.", "PASS Ask AI panel: off, no provider, approval, opt-out, access and keychain, working, stopped, answered with cross-probing citations, reviewed suggestion with one Undo, out of date, failed, activity and retention; a local agent's changes chosen in part, focus after Apply and Undo, Stop at once, the cost of marking a net at rest and in a drag, and tags off the writing.");
