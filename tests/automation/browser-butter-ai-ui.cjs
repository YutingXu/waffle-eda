"use strict";
// Ask AI panel walk: flag off, no provider, approval required, opted out, access settings, keychain
// states, working and stopped, answered with citations that cross-probe, suggested change reviewed and
// applied as one Undo step, out of date, failed, activity and its retention, and the "/" palette entry.
// Then a local agent (a stub of the desktop host, no real program): some of its changes chosen, applied and undone from
// the keyboard's place, a question stopped at once, an answer that streams in, what the next question tells of the thread,
// a login that ran out and a question over the limit, what marking a large net costs, at rest and
// while a part is dragged, and tags that keep off the writing of a sheet.
// Last a saved project folder: a question while it still loads, what the agent reads marked in the document that is open,
// a name pointed at and gone to, and a change applied, undone, done again, saved and opened again.
// node tests/automation/browser-butter-ai-ui.cjs [--shots OUTPUT_DIRECTORY]
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const H = require("./butter-intel-ui-shared.cjs");
const {waitUntil} = require("../support/page-checks.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");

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
    const followed = page.locator(".panel-ask .ui-notice", {hasText:"applied as one step. Other edits followed: step back with Edit › Undo."});
    await followed.waitFor();
    assert.equal(await followed.getByRole("button").count(), 0, "a receipt has no Undo once another edit followed");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Later edit");
    await page.evaluate(async () => { await WaffleNavHost.act("undo"); await WaffleNavHost.act("undo"); });
    assert.equal(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).value, part.id), part.value);

    // A suggestion that arrives once the panel is closed stays off the canvas until the panel is open again.
    const preview = () => page.evaluate(() => [WaffleAskUI.turns.at(-1).proposal, !!WaffleAgentOverlay.state().preview]);
    await page.evaluate(id => WaffleNavHost.select([id]), part.id);
    await input.fill("Rename with tolerance, once closed.");
    await input.press("Enter");
    await page.evaluate(() => WaffleAskUI.close());
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).status === "answered");
    assert.deepEqual(await preview(), ["pending", false]);
    await page.evaluate(() => WaffleAskUI.open());
    assert.deepEqual(await preview(), ["pending", true]);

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

    // The "/" palette offers Ask agent for free text; choosing it fills the composer without sending.
    const offered = await page.evaluate(() => WaffleIntelUI.paletteRows("How many vias are on the board?").map(r => r.label));
    assert.deepEqual(offered, ["Ask agent: How many vias are on the board?"]);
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

// WaffleHost's agent calls: a question that starts with Change drafts `edits` over MCP, Draw shows the widget that the
// description for the model has as its example with two of `figures`, and Hold never ends. Stream writes
// two blocks in pieces as `agentStream` lets it, and Login ends as Claude Code does when its login ran out. Shell uses a tool
// that Waffle did not give it, after its changes. A question with Stay is not ended. agentDrift: its program changed on disk.
function agentHost({edits = [], figures = []}) {
  const listeners = new Set(), replies = new Map(), emit = event => { for (const fn of listeners) fn(event); };
  const say = (turnId, ...rows) => emit({type:"stdout", turnId, text:rows.map(row => JSON.stringify(row) + "\n").join("")});
  const piece = text => ({type:"stream_event", event:{type:"content_block_delta", delta:{type:"text_delta", text}}}), block = text => ({type:"assistant", message:{content:[{type:"text", text}]}});
  const end = turnId => {
    say(turnId, block("Done."));
    emit({type:"exit", turnId, code:0, signal:null});
  };
  const play = async (turnId, input) => {
    const asked = input.split("\nThe user's question:\n").at(-1);
    globalThis.agentAsked = [...(globalThis.agentAsked ?? []), asked];
    globalThis.agentFound = WaffleAskUI.turns.at(-2)?.proposal;
    globalThis.endAgentTurn = () => end(turnId);
    globalThis.agentCall = (name, args) => emit({type:"mcp_request", turnId, requestId:name, message:{jsonrpc:"2.0", id:name, method:"tools/call", params:{name, arguments:args}}});
    await new Promise(r => setTimeout(r, 0));
    if (asked.includes("Half")) say(turnId, piece("The first half"));
    if (asked.startsWith("Hold")) return;
    if (asked.startsWith("Login")) {
      const said = "Failed to authenticate: this login reached its time limit";
      say(turnId, block(said), {type:"result", subtype:"success", is_error:true, result:said});
      return emit({type:"exit", turnId, code:1, signal:null});
    }
    if (asked.startsWith("Stream")) {
      globalThis.agentStream = {pieces:list => say(turnId, ...list.map(piece)), block:text => say(turnId, block(text)),
        end:text => { say(turnId, {type:"result", result:text}); emit({type:"exit", turnId, code:0, signal:null}); }};
      return;
    }
    // Like a real one, it tells of each call on its own output too.
    const calls = asked.startsWith("Draw") ? [{title:"Filter", html:/<script>[^]*?<\/script>/.exec(WaffleAgentToolList.find(tool => tool.name === "render_artifact").description)[0]}, ...figures].map(args => ["render_artifact", args])
      : /^(Change|Shell)/.test(asked) ? edits.map(({document_id, id, field, value, part}) => ["set_values", {document_id, changes:[{[part ? "component_id" : "object_id"]:id, [field]:value}]}]) : [];
    for (const [n, [name, args]] of calls.entries()) await new Promise(done => {
      say(turnId, {type:"assistant", message:{content:[{type:"tool_use", id:"u" + n, name:"mcp__waffle__" + name, input:args}]}});
      replies.set("r" + n, done);
      emit({type:"mcp_request", turnId, requestId:"r" + n, message:{jsonrpc:"2.0", id:n, method:"tools/call", params:{name, arguments:args}}});
    });
    if (asked.startsWith("Shell")) say(turnId, {type:"assistant", message:{content:[{type:"tool_use", id:"b1", name:"Bash", input:{command:"ls"}}]}}, {type:"user", message:{content:[{type:"tool_result", tool_use_id:"b1", content:"README"}]}});
    if (!/Shell|Stay/.test(asked)) end(turnId);
  };
  const tool = {path:"/bin/claude", resolvedPath:"/bin/claude", sha256:"0".repeat(64)};
  globalThis.WaffleHost = Object.assign(globalThis.WaffleHost ?? {}, {agentAvailable:true, agentList:async () => ({platform:"macos", tools:{"claude-code":tool}}),
    agentProbe:async () => [], agentChoose:async () => { if (!globalThis.agentDrift) return null; agentDrift = false; return tool; }, agentForget:async () => true, agentSend:async () => true, agentCancel:() => true,
    agentStart:async spec => { if (globalThis.agentDrift) throw Error("The pinned CLI binary changed on disk. Re-confirm it in Agent Access."); globalThis.agentSpec = spec; void play(spec.turnId, spec.stdinText); return {scratchDir:"/tmp/agent", mcpCommand:"/bin/waffle", mcpArgs:[]}; },
    agentMcpReply:(id, reply) => { replies.get(id)?.(reply); replies.delete(id); return true; },
    onAgentEvent:fn => { listeners.add(fn); return () => listeners.delete(fn); }});
}

async function agentWalk(browser, profile, shots) {
  const shot = (page, name) => H.shot(page, shots && path.join(shots, profile.name), name, "body");
  const {page, errors} = await H.openDemo(browser, profile, []);
  try {
    const edits = await page.evaluate(() => {
      const docs = WaffleNavHost.project().documents, board = docs.find(d => d.kind === "pcb"), sheet = docs.find(d => d.kind === "schematic");
      const value = (doc, ref, value) => ({document_id:doc.id, id:doc.items.find(i => i.kind === "part" && i.ref === ref).id, field:"value", value, part:true});
      return [...[["C1", "100 nF"], ["R1", "1 kΩ"], ["R2", "2 kΩ"]].flatMap(([ref, to]) => [value(board, ref, to), value(sheet, ref, to)]),
        ...["VDD", "GND"].map(net => ({document_id:board.id, id:board.items.find(i => i.kind === "track" && i.net === net).id, field:"width", value:.6}))]; // five rows
    });
    // A resonance of 80 between two pixels of the chart, and a log axis that starts at 0.
    const figures = [
      {title:"Peak", html:`<script>waffle.widget({params:{w:{net:"VDD",name:"Width",of:"width",unit:"mm",value:.1524,min:.1,max:.2,step:.0002},load:{name:"Load",options:["Light","Heavy"]}},
        view:[{note:"{net:VDD}"},{chart:{x:{name:"Frequency",unit:"Hz",min:1,max:1e6,log:true},y:{name:"Gain",min:0},lines:[{y:f=>1/Math.hypot(1-(f/1040)**2,f/1040/80)}]}}]})</script>`},
      {title:"Zero", html:`<script>waffle.widget({view:[{chart:{x:{min:0,max:1},y:{min:0,max:10,log:true},lines:[{y:x=>x+1}]}}]});
        waffleArtifact.values([{ref:"C1", unit:"F", start:1e-8, value:2e-8}]);
        addEventListener("message", e => { if (e.data.type === "waffle-artifact-reset") { waffleArtifact.probe({ref:"R1"}); location.href = "http://figure.test/"; } })</script>`}];
    await page.evaluate(agentHost, {edits, figures});
    await page.evaluate(async () => { await WaffleLazy.need("WaffleAskUI"); await WaffleAskUI.open(); await WaffleAskUI.refresh(); });
    const view = page.locator('[data-tool-surface="agent"]'), input = view.locator("textarea"), change = view.locator(".agent-change"), bar = page.locator(".agent-preview-bar");
    const words = async at => (await at.textContent()).replaceAll("\u00a0", " "); // a value and its unit have a no-break space
    const status = () => page.evaluate(() => WaffleAskUI.turns.at(-1)?.status), focused = () => words(page.locator("*:focus"));
    const told = spec => spec.stdinText.split("\n").filter(l => l.startsWith('{"question"')).map(l => JSON.parse(l));
    const primaries = () => view.locator("[data-variant=primary]").allTextContents();

    // Every place that names the changes names the chosen ones, and what was applied.
    await input.fill("Change them.");
    await input.press("Enter");
    await change.waitFor();
    assert.equal(await words(change.locator(".ui-section-title")), "C1 10 nF to 100 nF, R1 10 kΩ to 1 kΩ, R2 100 Ω to 2 kΩ, 2 more changes");
    await change.locator(".agent-change-row", {hasText:/^VDD track/}).locator("input").uncheck();
    await change.locator(".agent-change-row", {hasText:/^R2/}).locator("input").uncheck();
    const some = "C1 10 nF to 100 nF, R1 10 kΩ to 1 kΩ, GND tracks to 0.6 mm";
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
    assert.equal(await page.evaluate(() => WaffleAskUI.turns.at(-1).reads.length), edits.length, "each call is stored once");

    // Review shows and applies the ticked changes, and leaves the ticks as they were. Undone in the editor, the receipt says so.
    const values = () => page.evaluate(edits => edits.map(e => {
      const item = WaffleNavHost.project().documents.flatMap(d => d.items).find(i => i.id === e.id);
      return item[e.field];
    }), edits);
    const before = await values(), last = change.last(), review = page.locator("dialog[open].intel-review-dialog");
    await input.fill("Change them again.");
    await input.press("Enter");
    await last.getByRole("button", {name:"Apply 5 changes"}).waitFor();
    const boxes = last.locator(".agent-change-row input");
    for (let i = 0; i < 5; i++) await boxes.nth(i).uncheck();
    assert.ok(await last.getByRole("button", {name:"Review…"}).isDisabled());
    await boxes.nth(1).check();
    await boxes.nth(4).check();
    await last.getByRole("button", {name:"Review…"}).click();
    await review.waitFor();
    assert.equal(await review.getByRole("listitem").count(), 3, "R1 on the board and on its sheet, and a track");
    await review.getByRole("button", {name:"Cancel"}).click();
    assert.deepEqual(await boxes.evaluateAll(all => all.map(b => b.checked)), [false, true, false, false, true]);
    await last.getByRole("button", {name:"Review…"}).click();
    await review.getByRole("button", {name:"Apply 2 changes"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    const chosen = await page.evaluate(() => { const t = WaffleAskUI.turns.at(-1); return [...t.enabledOps].map(n => t.result.proposal.ops[n].id); });
    assert.equal(chosen.length, 3);
    assert.deepEqual((await values()).map((v, i) => v !== before[i]), edits.map(e => chosen.includes(e.id)));
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "undone");
    assert.deepEqual(await values(), before);

    // A question that is asked while the agent works waits in sight, and is asked when the answer has ended.
    const half = () => view.locator(".ui-exchange:last-child", {hasText:"The first half"}).waitFor();
    const waits = view.locator(".agent-queued"), asked = () => page.evaluate(() => agentAsked.length);
    await input.fill("Hold it, Half way.");
    await input.press("Enter");
    await view.getByText("The first half").waitFor();
    await input.fill("Not this one.");
    await input.press("Enter");
    await input.fill("Hold the next one.");
    await input.press("Enter");
    assert.deepEqual([await waits.count(), await input.inputValue()], [2, ""]);
    await waits.first().getByRole("button", {name:"Remove this question"}).click();
    await shot(page, "15-waits");
    const count = await asked();
    await page.evaluate(() => endAgentTurn());
    await page.waitForFunction(n => agentAsked.length === n + 1, count);
    assert.deepEqual([await page.evaluate(() => agentAsked.at(-1)), told(await page.evaluate(() => agentSpec)).at(-1)],
      ["Hold the next one.", {question:"Hold it, Half way.", answer:"Done."}], "with the answer before it in its record");
    assert.deepEqual([await waits.count(), await status(), await page.evaluate(() => WaffleAskUI.turns.at(-2).status)], [0, "working", "answered"]);
    assert.match(await view.locator(".ui-exchange").last().textContent(), /Shared with Claude Code: Sensor board and this thread, Review mode/);
    // Escape stops the agent, says so, keeps what it wrote and gives back what waited.
    await input.press("Escape");
    await input.fill("Hold, Half again.");
    await input.press("Enter");
    await half();
    await input.fill("What about R1?");
    await input.press("Enter");
    await input.press("Escape");
    const stopped = view.locator(".ui-exchange").last();
    assert.equal(await status(), "failed");
    assert.match(await stopped.textContent(), /The first half.*Stopped\. *The answer so far is kept\./s);
    assert.deepEqual([await waits.count(), await input.inputValue()], [0, "What about R1?"]);
    await shot(page, "16-stopped");

    // Closed, the panel takes its preview off the canvas. Open again, it goes on where it was.
    await input.fill("Change them once more.");
    await input.press("Enter");
    await last.getByRole("button", {name:"Apply 5 changes"}).waitFor();
    await input.fill("Not asked yet");
    const previews = () => page.evaluate(() => [!!WaffleAgentOverlay.state().preview, document.querySelectorAll(".agent-preview-bar").length]);
    const shown = await previews(), turnsBefore = await page.evaluate(() => WaffleAskUI.turns.length);
    assert.equal(shown[0], true);
    await page.evaluate(() => WaffleAskUI.close());
    assert.deepEqual(await previews(), [false, 0]);
    await page.evaluate(async () => { await WaffleAskUI.refresh(); await WaffleAskUI.open(); });
    await last.getByRole("button", {name:"Apply 5 changes"}).waitFor();
    assert.deepEqual([await previews(), await input.inputValue(), await page.evaluate(() => WaffleAskUI.turns.length)], [shown, "Not asked yet", turnsBefore]);
    // A change that went out of date while the panel was closed says so.
    await page.evaluate(() => WaffleAskUI.close());
    await page.evaluate(edits => { const h = WaffleNavHost, all = h.project().documents.flatMap(d => d.items); h.edit(() => { for (const e of edits) all.find(i => i.id === e.id)[e.field] = e.field === "width" ? .7 : "1 nF"; }, "Set values"); }, edits);
    await page.evaluate(() => WaffleAskUI.open());
    await last.getByText("Out of date.").waitFor();
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // The next question goes on from what waits: an answer that changes nothing leaves it, one that does takes its place.
    await last.getByRole("button", {name:"Apply 5 changes"}).waitFor();
    await last.locator(".agent-change-row input").first().uncheck();
    const waiting = await page.evaluate(() => WaffleAskUI.turns.length), nth = n => page.evaluate(n => WaffleAskUI.turns[n].proposal, n);
    await input.fill("And is it good?");
    await input.press("Enter");
    await page.waitForFunction(n => WaffleAskUI.turns[n]?.status === "answered", waiting);
    const open = told(await page.evaluate(() => agentSpec)).at(-1).suggested;
    assert.deepEqual([open.state, open.changes.length, open.left_out.length, await nth(waiting - 1), await nth(waiting)], ["still open", 6, 2, "pending", undefined]);
    await input.fill("Change what is missing.");
    await input.press("Enter");
    await last.getByRole("button", {name:"Apply 5 changes"}).waitFor();
    assert.deepEqual([await nth(waiting - 1), await nth(waiting + 1), await view.locator(".agent-apply").count()], ["replaced", "pending", 1]);
    assert.deepEqual(await page.evaluate(() => { const ids = WaffleAskUI.turns.at(-1).result.draft.map(s => s.id); return [ids.length, ids.at(-1)]; }), [8, "s10"], "six of the steps are the old ones");
    await view.getByText("A later answer went on from this suggestion.").waitFor();
    await shot(page, "17-replaced");
    // Applied and undone it waits no more, so the question after it starts with an empty draft.
    const settle = async () => {
      await last.getByRole("button", {name:"Apply 5 changes"}).click();
      await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
      await page.evaluate(() => WaffleNavHost.act("undo"));
      assert.deepEqual(await values(), before);
      await input.fill("");
    };
    await settle();

    // A region is attached by a drag on the canvas. Escape or another tool during the drag ends it, and the release that follows attaches nothing.
    const chips = view.locator(".ui-composer .ui-chips .ui-chip"), region = async finish => {
      const n = await chips.count();
      await view.getByRole("button", {name:"Snip a region of the canvas", exact:true}).click();
      const box = await page.evaluate(() => { const c = WaffleNavHost.canvas().getBoundingClientRect(), v = WaffleNavHost.view(); return [[15, 4.2], [24, 14.2]].map(q => { const s = v.worldToScreen(q); return [c.left + s[0], c.top + s[1]]; }); });
      await page.mouse.move(...box[0]);
      await page.mouse.down();
      await page.mouse.move(...box[1], {steps:4});
      await finish();
      await page.mouse.up();
      await page.locator(".agent-snip-shield").waitFor({state:"detached"}); // (the picture is taken in the next frame)
      return await chips.count() - n;
    };
    assert.equal(await region(() => page.keyboard.press("Escape")), 0);
    for (const tool of ["select", "pan", "comment-mode", "lasso-select"]) {
      assert.equal(await region(async () => {
        await page.evaluate(tool => WaffleNavHost.act(tool), tool);
        await page.locator(".agent-snip-shield").waitFor({state:"detached"});
      }), 0, tool);
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest(".ui-composer")), false, tool + " keeps the keyboard");
      await page.evaluate(() => WaffleNavHost.act("select"));
    }
    // Delete is the snip's while it is open. The chip shows what was drawn there, by either renderer.
    const items = () => page.evaluate(() => { const h = WaffleNavHost; return [h.doc().items.length, h.selection().length]; }), selected = await page.evaluate(() => { const h = WaffleNavHost, part = h.doc().items.find(i => i.kind === "part"); h.select([part.id], part.id); return [h.doc().items.length, 1]; });
    for (const renderer of ["gpu", "2d"]) {
      await page.evaluate(renderer => WafflePrefs.set("display.renderer", renderer), renderer);
      await page.waitForFunction(gpu => [...document.querySelectorAll("canvas.atrium-gpu-board")].some(c => c.style.display !== "none") === gpu, renderer === "gpu");
      assert.equal(await region(() => page.keyboard.press("Delete")), 1);
      assert.deepEqual(await items(), selected);
      const drawn = await chips.last().locator("img").evaluate(async img => { await img.decode(); const c = Object.assign(document.createElement("canvas"), {width:64, height:64}), g = c.getContext("2d"); g.drawImage(img, 0, 0, 64, 64);
        const seen = new Map(), d = g.getImageData(0, 0, 64, 64).data; for (let i = 0; i < d.length; i += 4) { const key = d.slice(i, i + 3).join(); seen.set(key, (seen.get(key) || 0) + 1); } return 4096 - Math.max(...seen.values()); });
      assert.ok(drawn > 200, renderer + ": " + drawn + " of 4096 pixels are not the background");
      if (renderer === "gpu") await chips.last().getByRole("button").last().click();
    }
    await page.evaluate(() => WafflePrefs.set("display.renderer", "auto"));
    await chips.last().getByRole("button").last().click();
    // A wire holds no net of its own: the snip names the one that its sheet gives it. A tab over the drawing steps aside for the snip.
    const wire = await page.evaluate(async () => {
      const h = WaffleNavHost, board = h.currentId(), sheet = h.project().documents.find(d => d.kind === "schematic");
      await h.selectDocument(sheet.id);
      const {byWire} = WaffleHierarchy.sheetNets(h.project(), sheet, h.defs(), h), item = sheet.items.find(i => i.kind === "wire" && byWire.get(i.id)), [a, b] = item.points;
      const over = (await WaffleLazy.need("WaffleDocViews")).open("over-the-drawing", {title:"Over", mount() {}});
      WaffleAgentSnip.start(h, {onCapture:snip => { globalThis.snipped = snip; }});
      const covered = !over.hidden; WaffleDocViews.close("over-the-drawing");
      return {board, covered, net:byWire.get(item.id), at:[(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]};
    });
    assert.equal(wire.covered, false);
    const snipAt = async at => {
      const middle = await page.evaluate(async at => {
        const place = () => { const c = WaffleNavHost.canvas().getBoundingClientRect(), s = WaffleNavHost.view().worldToScreen(at); return [c.left + s[0], c.top + s[1]]; };
        for (let was = "", now = place(), still = 0; still < 3; was = String(now), now = place()) { still = String(now) === was ? still + 1 : 0; await new Promise(requestAnimationFrame); } // the sheet that opened has its place
        return place();
      }, at);
      await page.mouse.move(middle[0] - 10, middle[1] - 10);
      await page.mouse.down();
      await page.mouse.move(middle[0] + 10, middle[1] + 10, {steps:3});
      const says = await page.locator(".agent-preview-bar .ui-notice-title").textContent();
      await page.mouse.up();
      return page.waitForFunction(() => { const s = globalThis.snipped; globalThis.snipped = null; return s && {parts:s.parts, nets:s.nets}; }).then(async h => ({says, ...await h.jsonValue()}));
    };
    assert.ok((await snipAt(wire.at)).nets.includes(wire.net), wire.net);
    // In the tab of a channel everything goes by the names that are drawn there: the snip, the menu, the chips, and each channel's part is another one.
    const pin = await page.evaluate(async () => {
      const h = WaffleNavHost, p = h.project(), top = h.doc(), child = Waffle.sheet("schematic", "Amp"), def = p.library.find(d => d.prefix === "R"), part = {id:"amp-r", kind:"part", ref:"R9", def:def.id, value:"10k", x:50, y:50, angle:0};
      const [x, y] = Waffle.pins(part, def, "schematic")[0].at;
      child.items.push(part, {id:"amp-l", kind:"netlabel", text:"VSENSE", x, y, angle:0});
      h.edit(() => { p.documents.push(child); top.items.push(WaffleSchObjects.make("sheetsymbol", [250, 150], {name:"Repeat(CH,1,2)", sheet:child.id, entries:[]})); });
      await h.selectDocument(child.id);
      return [x, y];
    });
    await page.locator("#channel-tab-bar [role=tab]", {hasText:"CH2"}).click();
    await page.evaluate(() => WaffleAgentSnip.start(WaffleNavHost, {onCapture:snip => { globalThis.snipped = snip; }}));
    assert.deepEqual(await snipAt(pin), {says:"Holds R9_CH2.", parts:["R9_CH2"], nets:["VSENSE_CH2"]});
    const [overX, overY] = await page.evaluate(() => { const h = WaffleNavHost, canvas = h.canvas(), c = canvas.getBoundingClientRect(), i = h.doc().items.find(i => i.id === "amp-r");
      const on = Array.from({length:81}, (_, n) => h.view().worldToScreen([i.x + n % 9 - 4, i.y + Math.floor(n / 9) / 2 - 2])).map(s => [c.left + s[0], c.top + s[1]]); return on.find(([x, y]) => h.hit(canvas, x, y)?.item?.id === "amp-r"); }); // beside its label
    await page.mouse.move(overX + 60, overY + 60); await page.mouse.move(overX, overY);
    await page.locator(".ui-tooltip.is-card", {hasText:"R9_CH2"}).waitFor();
    const askAbout = id => page.evaluate(async id => { const h = WaffleNavHost, item = h.doc().items.find(i => i.id === id); await WaffleAskUI.open({item, documentId:h.doc().id}); }, id);
    for (const [n, [id, name]] of [["amp-r", "R9_CH2"], ["amp-l", "VSENSE_CH2"]].entries()) {
      await page.evaluate(id => { const h = WaffleNavHost; h.select([id], id); h.canvas().focus(); h.act("context-menu"); }, id);
      await page.getByRole("menuitem", {name:"Ask agent about " + name}).click();
      await chips.nth(n).waitFor();
    }
    await page.evaluate(() => WaffleNavHost.setHighlight("VSENSE"));
    await view.getByText(/net VSENSE_CH2/).first().waitFor();
    await page.evaluate(() => WaffleNavHost.setHighlight(""));
    await page.locator("#channel-tab-bar [role=tab]", {hasText:"CH1"}).click();
    // An answer that has these names leads to them, in the channel that each is of.
    await page.evaluate(() => { WaffleAskUI.turns.push({prompt:"R9?", kind:"local", provider:"claude-code", providerLabel:"Claude Code", status:"answered", reads:[], artifacts:[], result:{status:"answered", text:"R9_CH2 sets VSENSE_CH2. On the sheet R9 sits on VSENSE.", citations:[]}}); return WaffleAskUI.refresh(); });
    const named = view.locator(".ui-exchange").last().locator(".ui-mention"), channel = page.locator("#channel-tab-bar [aria-selected=true]");
    assert.deepEqual(await named.allTextContents(), ["R9_CH2", "VSENSE_CH2", "R9", "VSENSE"]);
    await page.evaluate(() => WaffleNavHost.select([]));
    await named.first().click();
    await page.waitForFunction(() => WaffleNavHost.selection()[0] === "amp-r");
    assert.equal(await channel.textContent(), "CH2");
    await page.locator("#channel-tab-bar [role=tab]", {hasText:"CH1"}).click();
    await named.nth(1).click();
    await page.waitForFunction(() => { const h = WaffleNavHost; return h.highlight() === "VSENSE_CH2" && h.highlightMembers(h.doc())?.ids.has("amp-l"); });
    assert.equal(await channel.textContent(), "CH2");
    await page.evaluate(() => { WaffleNavHost.setHighlight(""); WaffleNavHost.select([]); WaffleAskUI.turns.pop(); return WaffleAskUI.refresh(); });
    await page.locator("#channel-tab-bar [role=tab]", {hasText:"CH1"}).click();
    await askAbout("amp-r");
    assert.deepEqual((await chips.allTextContents()).map(text => text.trim()), ["R9_CH2×", "VSENSE_CH2×", "R9_CH1×"]);
    while (await chips.count()) await chips.last().getByRole("button").last().click();
    await page.evaluate(id => { WaffleNavHost.act("undo"); return WaffleNavHost.selectDocument(id); }, wire.board);

    // Write mode asks first and then is on, and a thread with questions asks before it goes.
    const modal = name => page.getByRole("dialog", {name, exact:true}), trust = view.locator(".agent-trust");
    await trust.click();
    await page.getByRole("menuitemradio", {name:/^Write/}).click();
    await modal("Allow changes?").getByRole("button", {name:"Cancel"}).click();
    assert.equal(await trust.textContent(), "Review");
    await trust.click();
    await page.getByRole("menuitemradio", {name:/^Write/}).click();
    await modal("Allow changes?").getByRole("button", {name:"Allow changes"}).click();
    assert.equal(await trust.textContent(), "Write");
    // In Write mode a waiting question is asked once the changes of the answer are in, however long that takes.
    await page.evaluate(() => { const AI = globalThis.agentAI = WaffleAI; globalThis.WaffleAI = {...AI, apply:async (...args) => { await new Promise(r => setTimeout(r, 50)); return AI.apply(...args); }}; });
    await input.fill("Change them, and apply.");
    await input.press("Enter");
    await input.fill("Hold after that.");
    await input.press("Enter");
    await page.waitForFunction(() => /Hold after that/.test(agentAsked.at(-1)));
    assert.equal(await page.evaluate(() => { globalThis.WaffleAI = agentAI; return agentFound; }), "applied");
    assert.notDeepEqual(await values(), before);
    await input.press("Escape");
    // The receipt has its Undo until another edit follows.
    const receipt = last.locator(".ui-notice");
    assert.equal(await receipt.getByRole("button", {name:"Undo"}).count(), 1);
    await page.evaluate(edits => { const h = WaffleNavHost, all = h.project().documents.flatMap(d => d.items); h.edit(() => { for (const e of edits) all.find(i => i.id === e.id)[e.field] = e.field === "width" ? .7 : "1 nF"; }, "Set values"); }, edits);
    assert.deepEqual([await receipt.textContent(), await receipt.getByRole("button").count()], ["5 changes applied as one step. Other edits followed: step back with Edit › Undo.", 0]);
    await page.evaluate(async () => { await WaffleNavHost.act("undo"); await WaffleNavHost.act("undo"); });
    assert.deepEqual(await values(), before);
    await receipt.getByText("Undone.", {exact:true}).waitFor();
    await trust.click();
    await page.getByRole("menuitemradio", {name:/^Review/}).click();

    const left = [];
    await page.route("http://figure.test/**", r => { left.push(r.request().url()); return r.abort(); });
    // A widget as the description for the model shows it: it draws at once, reports its height once and recomputes as a slider
    // moves. The row under it is the app's: it tells what the design has, and hands a value back as a question that the user
    // sends. It never changes the design.
    await page.evaluate(() => { globalThis.widgetHeights = []; addEventListener("message", e => { if (e.data?.type === "waffle-artifact-resize") widgetHeights.push(e.data.instanceId); }); });
    await input.fill("Draw it.");
    await input.press("Enter");
    const askedBefore = await asked(), holds = text => page.waitForFunction(text => document.querySelector("[data-tool-surface=agent] textarea").value === text.replace(/(\d) /g, "$1\u00a0"), text);
    const figure = title => { const box = view.locator("figure").filter({has:page.locator(`iframe[aria-label="${title}"]`)}); return {box, in:box.frameLocator("iframe"), row:box.locator(".agent-artifact-values")}; };
    const filter = figure("Filter"), corner = filter.in.locator(".wk-figure"), slider = filter.in.locator("input[type=range]").first();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).status === "answered");
    // A frame out of view is not laid out by the browser, so look at each. A log axis from 0 says why it is not drawn.
    // The browser sends a press to what it last painted, so look at a figure before pressing in it.
    const look = async at => { await at.box.scrollIntoViewIfNeeded(); await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50))))); };
    for (const name of ["Zero", "Peak", "Filter"]) await look(figure(name));
    await figure("Zero").in.getByText(/could not be drawn: chart\.y: a log axis needs two ends above 0/).waitFor();
    await page.waitForFunction(() => widgetHeights.length === 3);
    await corner.getByText("79.6").waitFor();
    // The signs that a system font may lack stand as tall as a letter, in what is said, typed and drawn.
    const low = at => at.evaluate(n => { const pen = document.createElement("canvas").getContext("2d"), tall = sign => { const m = pen.measureText(sign); return m.actualBoundingBoxAscent + m.actualBoundingBoxDescent; };
      pen.font = "100px " + getComputedStyle(n).fontFamily; return [..."∥∠√Ω±≤≥"].filter(sign => tall(sign) < (/[∥√Ω]/.test(sign) ? .9 : .6) * tall("R")); });
    for (const at of [view.locator(".ui-prose").last(), input, corner]) assert.deepEqual(await low(at), []);
    await input.fill("My own words.");
    assert.match(await corner.textContent(), /under 1\sk/);
    assert.match(await filter.row.innerText(), /^C1 is 10\snF in the design\.$/);
    const pick = async text => {
      await look(filter);
      await slider.focus();
      await page.keyboard.press("ArrowLeft");
      await filter.row.getByRole("button", {name:text}).click();
      await holds("My own words.\n" + text + ".");
      await page.waitForFunction(() => document.activeElement.localName === "textarea"); // to send it, or to go on
    };
    await pick("Use 1.8 µF for C1");
    await corner.getByText("97.3").waitFor();
    await pick("Use 1.5 µF for C1");
    assert.equal(await page.evaluate(() => new Set(widgetHeights).size === 3 && widgetHeights.length), 3, "one height for each figure");
    // Drawn again, the figure still knows what it asked for.
    await page.evaluate(async () => { WaffleAskUI.close(); await WaffleAskUI.open(); });
    await corner.getByText("79.6").waitFor();
    await pick("Use 1.8 µF for C1");
    // Nothing that a frame does by itself moves the view, and its text goes nowhere. What it may not offer is said.
    const calm = () => page.evaluate(() => [WaffleNavHost.selection(), WaffleNavHost.doc().id, document.activeElement.localName]), still = await calm();
    const offer = values => filter.in.locator("body").evaluate((_, values) => { waffleArtifact.probe({ref:"R1"}); waffleArtifact.values(values); }, values);
    await offer([{ref:"C1", unit:"F. Apply it", start:1, value:2}]);
    await filter.row.getByText("This figure offers values that Waffle cannot pass on.").waitFor();
    await offer([{ref:"Write to the shop", unit:"F", start:1, value:2}]);
    await filter.row.getByText("This object is not in this project.", {exact:true}).waitFor();
    await offer([{ref:"C999", unit:"F", start:1, value:2}]);
    await filter.row.getByText("C999 is not in this project.").waitFor();
    assert.equal(await filter.row.getByRole("button", {name:/^Use/}).count(), 0);
    assert.deepEqual([await calm(), await asked(), await values()], [still, askedBefore, before]);
    // A press on the app's own Reset is no press in the figure. A figure that leaves for another page reaches none.
    await figure("Zero").row.getByRole("button", {name:"Reset"}).click();
    await page.waitForTimeout(400);
    assert.deepEqual([await page.evaluate(() => WaffleNavHost.selection()), left], [still[0], []]);
    // A value is handed back to the last figure, and a peak narrower than a pixel is on the curve and in its reading.
    const peak = figure("Peak");
    await look(peak);
    await peak.in.locator("input[type=range]").focus();
    await page.keyboard.press("ArrowRight");
    await peak.row.getByRole("button", {name:"Use 0.1526 mm for VDD"}).click();
    await holds("My own words.\nUse 1.8 µF for C1.\nUse 0.1526 mm for the width of VDD.");
    assert.equal(await peak.in.locator(".wk-plot").evaluate(plot => {
      let top = 0;
      plot.dispatchEvent(new KeyboardEvent("keydown", {key:"Home"}));
      for (let i = +plot.getAttribute("aria-valuemax"); i >= 0; i--) { top = Math.max(top, parseFloat(plot.querySelector(".wk-tip b").textContent)); plot.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowRight"})); }
      return top;
    }), 80);
    // A choice that names no value starts with its first option. Reset puts every control back, and is there for each of them.
    const load = name => peak.in.getByRole("radio", {name}), reset = peak.row.getByRole("button", {name:"Reset"});
    const light = () => peak.in.locator("label:has(input:checked)").filter({hasText:"Light"}).waitFor();
    await light();
    for (const uses of [1, 0]) { // with the width that was tried above, and with the load alone
      await load("Heavy").check();
      assert.equal(await peak.row.getByRole("button", {name:/^Use/}).count(), uses);
      await reset.click();
      await reset.waitFor({state:"hidden"});
      await light();
    }
    // The names lead to the design, a net as well as a part, also on a sheet that has it only as a label.
    await look(filter);
    await filter.in.getByRole("button", {name:"C1", exact:true}).click();
    await waitUntil(page, () => { const [id] = WaffleNavHost.selection(); return WaffleNavHost.doc().items.find(i => i.id === id)?.ref === "C1"; });
    await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.documentRefs().find(d => d.kind === "schematic").id));
    await look(peak);
    await peak.in.getByRole("button", {name:"VDD", exact:true}).first().click();
    // A net goes by its name: it is lit until the next question, and its copper or wires are not what the user chose.
    await waitUntil(page, () => WaffleNavHost.doc().kind === "schematic" && WaffleNavHost.highlight() === "VDD");
    assert.deepEqual([await page.evaluate(() => WaffleNavHost.selection()), /net VDD/.test(await view.locator(".ui-composer").evaluate(el => el.closest(".agent-composer-wrap").textContent))], [[], true]);
    await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.documentRefs().find(d => d.kind === "pcb").id));
    await shot(page, "17-widget");
    await page.evaluate(() => WaffleNavHost.select([]));
    await input.fill("");

    await view.getByRole("button", {name:"More", exact:true}).click();
    await page.getByRole("menuitem", {name:"Delete thread…"}).click();
    await modal("Delete this thread?").getByRole("button", {name:"Delete"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.length === 0);

    // Between questions the tools answer too, under their older names.
    const checks = await page.evaluate(() => Promise.all(["list_findings", "run_erc", "list_problems"].map(async name => JSON.parse((await WaffleAskUI.bridge().handleRequest({jsonrpc:"2.0", id:name, method:"tools/call", params:{name, arguments:{}}})).result.content[0].text))));
    assert.deepEqual(checks.slice(0, 2).map(c => c.passed), [true, true]);
    // A total is the number that the user reads in the status bar, and a title the row of the Messages panel.
    const [counted, titles] = await page.evaluate(() => [Number(/\d+/.exec(document.getElementById("status-problems").textContent)?.[0] ?? 0), WaffleChecks.listed(WaffleNavHost.project()).findings.map(v => v.text).sort()]);
    assert.deepEqual([checks[0].open.total + checks[1].open.total, checks[2].total, checks[2].items.map(v => v.title).sort()], [counted, counted, titles]);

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

    // An answer shows as it is written, at most once a frame. A block that was read stays when the next one comes and when
    // the run ends, and who has scrolled away stays there.
    await input.fill("Stream it.");
    await input.press("Enter");
    await page.waitForFunction(() => globalThis.agentStream);
    const streamed = await page.evaluate(async () => {
      const S = agentStream, body = document.querySelector(".agent-body"), text = () => document.querySelector(".ui-exchange:last-child .intel-answer")?.textContent || "";
      const frame = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      let drawn = 0;
      const watch = new MutationObserver(rows => { drawn += rows.filter(r => [...r.addedNodes].some(n => n.querySelector?.(".intel-answer"))).length; });
      watch.observe(document.querySelector(".ui-exchange:last-child"), {childList:true});
      for (let i = 0; i < 40; i++) S.pieces(["w" + i + " "]);
      await frame();
      const first = [text(), drawn];
      S.block(Array.from({length:40}, (_, i) => "w" + i).join(" "));
      S.pieces(["Then ", "**more"]);
      await frame();
      const second = text();
      S.pieces(["**.", "\n\n" + "A long line. ".repeat(200)]);
      await frame();
      body.scrollTop = 0; body.dispatchEvent(new Event("scroll"));
      await frame();
      S.block("Then **more**.\n\n" + "A long line. ".repeat(200));
      S.end("Then **more**.");
      await frame();
      watch.disconnect();
      return {first, second, last:text(), top:body.scrollTop, status:WaffleAskUI.turns.at(-1).status};
    });
    assert.match(streamed.first[0], /^w0 .* w39$/);
    assert.equal(streamed.first[1], 1, "forty pieces are one redraw");
    assert.match(streamed.second, /w39Then more$/, "the first block stays");
    assert.match(streamed.last, /^w0 .*w39Then more\.A long line/);
    assert.deepEqual([streamed.status, streamed.top], ["answered", 0]);
    // Nor does the question that waited take the reader away when it goes out.
    await page.evaluate(() => { agentStream = null; });
    await input.fill("Stream it again.");
    await input.press("Enter");
    await page.waitForFunction(() => agentStream);
    await input.fill("Hold after it.");
    await input.press("Enter");
    const top = await page.evaluate(async () => {
      const body = document.querySelector(".agent-body"), frame = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      agentStream.pieces(["A long line. ".repeat(200)]);
      await frame();
      body.scrollTop = 0; body.dispatchEvent(new Event("scroll"));
      agentStream.end("");
      await frame();
      return [WaffleAskUI.turns.at(-1).prompt, WaffleAskUI.turns.at(-1).status, body.scrollTop];
    });
    assert.deepEqual(top, ["Hold after it.", "working", 0]);
    await input.press("Escape");

    // The next question tells the thread as it is now: what was applied, and what Edit › Undo took back.
    const ask = async text => { await input.fill(text); await input.press("Enter"); await page.waitForFunction(q => WaffleAskUI.turns.at(-1).prompt === q && WaffleAskUI.turns.at(-1).status !== "working", text); return page.evaluate(() => agentSpec); };
    await ask("Change them for good.");
    for (const n of [3, 4]) await boxes.nth(n).uncheck();
    await change.last().getByRole("button", {name:"Apply 3 changes"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    let rows = told(await ask("What did you do?"));
    assert.equal(rows.length, await page.evaluate(() => WaffleAskUI.turns.length - 1), "every earlier question is in it");
    const {suggested, question} = rows.at(-1);
    assert.deepEqual([question, suggested.state, suggested.changes.length, suggested.left_out.length, rows[0].no_answer], ["Change them for good.", "applied", 6, 2, "stopped by the user"]);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.match(await words(receipt), /Undone\./);
    await page.evaluate(() => WaffleNavHost.act("redo"));
    await receipt.getByRole("button", {name:"Undo"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-2).proposal === "undone");
    // Two steps back take back two answers.
    for (const [q, n] of [["Change three of them.", 3], ["Change the other two.", 2]]) {
      await ask(q);
      if (n === 3) for (const i of [3, 4]) await boxes.nth(i).uncheck();
      await last.getByRole("button", {name:"Apply " + n + " changes"}).click();
      await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    }
    await page.evaluate(async () => { await WaffleNavHost.act("undo"); await WaffleNavHost.act("undo"); });
    const spec = await ask("And now?");
    rows = told(spec);
    assert.deepEqual(rows.slice(-2).map(r => r.suggested.state), ["applied, then undone", "applied, then undone"]);
    assert.match(await words(change.last()), /Undone\./, "the page says the same");
    assert.ok(spec.args.includes("--system-prompt") && !spec.args.some(a => a.includes("And now?")) && spec.stdinText.endsWith("\nAnd now?"));
    assert.match(spec.stdinText, /"open_document":\{"name":"Sensor board"/);

    // A login that ran out is the sign-in state, with the command that renews it.
    await ask("Login?");
    const out = view.locator(".ui-exchange").last();
    assert.match(await words(out), /Claude Code is signed out\./);
    assert.equal(await page.evaluate(() => WaffleAskUI.turns.at(-1).loginCmd), "claude auth login");
    await out.getByRole("button", {name:"Copy sign-in command"}).waitFor();
    assert.equal(await out.locator(".intel-answer").count(), 0, "what a program says of its failure is not an answer");

    // A question over the limit stays whole in the field, with words for it, and does not go out.
    const asks = await page.evaluate(() => WaffleAskUI.turns.length);
    await input.fill("x".repeat(8012));
    assert.match(await view.locator(".ui-composer-status").textContent(), /12 characters too long/);
    assert.equal(await view.getByRole("button", {name:"Ask", exact:true}).isDisabled(), true);
    await input.press("Enter");
    assert.deepEqual([await page.evaluate(() => WaffleAskUI.turns.length), (await input.inputValue()).length], [asks, 8012]);
    await input.fill("");
    // The same while the agent works, when a question would wait.
    await input.fill("Hold, Half of it.");
    await input.press("Enter");
    await half();
    await input.fill("x".repeat(8001));
    await input.press("Enter");
    assert.deepEqual([await waits.count(), (await input.inputValue()).length], [0, 8001]);
    await input.fill("");
    await input.press("Escape");
    const kept = told(await ask("Go on.")).at(-1);
    assert.deepEqual(kept, {question:"Hold, Half of it.", answer:"The first half", unfinished:"stopped by the user"}, "the answer so far is in the record, as unfinished");

    // A question goes on while the user looks at another sheet, and what it drafted is there.
    await input.fill("Change them on every sheet.");
    await page.evaluate(() => { const h = WaffleNavHost, off = WaffleHost.agentMcpReply; WaffleHost.agentMcpReply = (id, reply) => { WaffleHost.agentMcpReply = off; h.selectDocument(h.project().documents.find(d => d.id !== h.currentId()).id); return off(id, reply); }; });
    await input.press("Enter");
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).status !== "working");
    assert.deepEqual(await page.evaluate(() => { const t = WaffleAskUI.turns.at(-1); return [t.status, t.proposal, t.result.proposal.steps.length]; }), ["answered", "pending", 5]);
    await page.evaluate(() => { const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id); });
    await settle();
    // Write mode asks again before it applies: who went back to Review during the check decides.
    const mode = async name => { await trust.click(); await page.getByRole("menuitemradio", {name}).click(); };
    await mode(/^Write/);
    await page.evaluate(() => { const real = globalThis.WaffleAgentDraft; globalThis.WaffleAgentDraft = {...real, check:async (...args) => { const found = {...await real.check(...args), introduced:{total:0, items:[]}, complete:true}; await new Promise(go => { globalThis.endCheck = go; }); globalThis.WaffleAgentDraft = real; return found; }}; });
    const design = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project().documents)), held = await design();
    await ask("Change them now.");
    await page.waitForFunction(() => globalThis.endCheck);
    await mode(/^Review/);
    await page.evaluate(() => endCheck());
    await page.waitForFunction(() => !WaffleAskUI.turns.at(-1).applying);
    assert.deepEqual([await page.evaluate(() => WaffleAskUI.turns.at(-1).proposal), await design() === held], ["pending", true]);

    // A new thread starts with nothing of the old one, and the old one comes back whole.
    await page.evaluate(() => WaffleAskUI.newThread());
    assert.deepEqual(told(await ask("Fresh start.")), []);
    await page.evaluate(() => { const old = [...document.querySelectorAll("[data-thread-id]")].at(-1); return WaffleAskUI.selectThread(old.dataset.threadId); });
    assert.equal(told(await ask("Back again.")).length, asks + 4);

    // Another project takes nothing of this thread, and Write is asked for again. Back here, the thread has its answer so
    // far, and what waited is in the field.
    await trust.click();
    await page.getByRole("menuitemradio", {name:/^Write/}).click();
    await input.fill("Hold, Half more.");
    await input.press("Enter");
    await half();
    await input.fill("Not lost.");
    await input.press("Enter");
    const other = () => page.evaluate(async () => { const h = WaffleNavHost, id = h.activeProjectId(), field = document.querySelector(".intel-composer-input");
      const off = h.on("replace", () => queueMicrotask(() => { globalThis.leftOver = field?.value ?? ""; }));
      await h.openProject(Waffle.project("Other", []), {forceNewSlot:true, dirty:false}); off(); globalThis.stayed = !!document.querySelector('[data-tool-surface="agent"] textarea'); await WaffleAskUI.open(); return id; });
    const back = id => page.evaluate(async id => { await WaffleNavHost.activateProject(id); await WaffleAskUI.open(); }, id), home = await other();
    await page.waitForFunction(() => WaffleAskUI.turns.length === 0 && !document.querySelector(".agent-queued"));
    await page.getByText("Claude Code: Stopped because another project or draft was opened.").first().waitFor();
    assert.equal(await page.evaluate(() => stayed), true, "the view stays open");
    assert.deepEqual([await page.evaluate(() => leftOver), await input.inputValue(), await trust.textContent()], ["", "", "Review"], "not even until the threads of the other project are read");
    await back(home);
    await waitUntil(page, () => document.querySelector(".intel-composer-input").value === "Not lost.");
    assert.deepEqual(await page.evaluate(() => { const t = WaffleAskUI.turns.at(-1); return [t.prompt, t.code, t.result.text]; }), ["Hold, Half more.", "project_left", "The first half"]);
    await view.getByText("Stopped because another project or draft was opened.").waitFor();
    // The same when the panel is closed before the switch.
    await trust.click();
    await page.getByRole("menuitemradio", {name:/^Write/}).click();
    await modal("Allow changes?").getByRole("button", {name:"Allow changes"}).click();
    await input.fill("Kept too.");
    await page.evaluate(() => WaffleAskUI.close());
    await other();
    assert.deepEqual([await page.evaluate(() => leftOver), await input.inputValue(), await trust.textContent()], ["", "", "Review"], "not even until the threads of the other project are read");
    await back(home);
    await waitUntil(page, () => document.querySelector(".intel-composer-input").value === "Kept too.");
    await input.fill("");
    // A copy of the project has its ID and its threads, and what waits was made for the other design.
    const newest = () => page.evaluate(() => [WaffleAskUI.turns.findLast(t => t.proposal).proposal, document.querySelector(".agent-trust").textContent]);
    await trust.click();
    await page.getByRole("menuitemradio", {name:/^Write/}).click();
    await modal("Allow changes?").getByRole("button", {name:"Allow changes"}).click();
    assert.deepEqual(await newest(), ["pending", "Write"]);
    await page.evaluate(async () => { WaffleAskUI.close(); await WaffleNavHost.openProject(structuredClone(WaffleNavHost.project()), {forceNewSlot:true, dirty:false}); await WaffleAskUI.open(); });
    assert.deepEqual(await newest(), ["stale", "Review"]);
    await back(home);
    assert.deepEqual(await newest(), ["pending", "Review"]);
    // A question that was typed before a look at another project, and is sent now, does not come back as a draft at the next start.
    const scope = await page.evaluate(() => WaffleAgentStore.scopeKey(WaffleNavHost)), stored = draft => waitUntil(page, async ([scope, draft]) => (await WaffleAgentStore.listThreads(scope))[0].draftText === draft, [scope, draft]);
    await other();
    const away = await page.evaluate(() => WaffleNavHost.activeProjectId());
    await back(home);
    await stored("");
    await page.evaluate(id => { const field = document.querySelector(".intel-composer-input"); field.value = "Typed before."; field.dispatchEvent(new Event("input", {bubbles:true})); return WaffleNavHost.activateProject(id); }, away); // before the typing is stored by itself
    await stored("Typed before.");
    await back(home);
    await waitUntil(page, () => document.querySelector(".intel-composer-input").value === "Typed before.");
    await input.press("Enter");
    await stored("");
    // A draft that could not be stored is stored by the next save.
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).status !== "working");
    await page.waitForTimeout(300); // what the answer still has to store
    await page.evaluate(() => { const {put} = IDBObjectStore.prototype; IDBObjectStore.prototype.put = function (row) { IDBObjectStore.prototype.put = put; globalThis.unstored = row.drafts.at(-1)?.text; const asked = put.call(this, row); this.transaction.abort(); return asked; }; });
    await input.fill("A long question.");
    await page.waitForFunction(() => globalThis.unstored === "A long question.");
    await mode(/^Read/); await mode(/^Review/);
    await stored("A long question.");
    await input.fill("");
    await stored("");
    // Both copies are open on one stored thread, also in two windows: what each asks is kept, once, whoever saves last. So it is with what was stored before a question had an ID and each copy a text of its own.
    assert.deepEqual(await page.evaluate(async () => {
      const Store = WaffleAgentStore, thread = Store.createThreadRecord("two copies"), ask = (t, prompt) => t.turns.push({prompt, status:"answered"}), all = async () => (await Store.listThreads("two copies")).map(t => t.turns.map(x => x.prompt));
      ask(thread, "First");
      const old = structuredClone(await Store.saveThread(thread)); delete old.turns[0].id; delete old.drafts; old.draftText = "From before";
      const db = await new Promise(done => { const r = indexedDB.open("waffle-agent-sessions-v1"); r.onsuccess = () => done(r.result); });
      await new Promise(done => { const tx = db.transaction("threads", "readwrite"); tx.objectStore("threads").put(old); tx.oncomplete = done; }); db.close();
      const [[one], [two]] = [await Store.listThreads("two copies"), await Store.listThreads("two copies")];
      const texts = [one.draftText]; two.draftText = "Typed";
      ask(one, "Second"); ask(two, "Third");
      await Promise.all([Store.saveThread(one), Store.saveThread(two)]); await Store.saveThread(one);
      texts.push((await Store.listThreads("two copies"))[0].draftText);
      const kept = await all(); await Store.deleteThread(thread.id); return [kept, texts];
    }), [[["First", "Second", "Third"]], ["From before", "Typed"]]);

    // Access says plainly which agents Waffle cannot confine.
    await page.evaluate(() => WaffleAskUI.setTab("access"));
    await view.getByText("Antigravity and Gemini CLI also keep their own tools, settings and hooks, which Waffle cannot turn off.").waitFor();
    await shot(page, "15-access");
    await page.evaluate(() => WaffleAskUI.setTab("ask"));

    // A net is marked in as many canvas passes for 1500 tracks as for 100.
    const passes = await page.evaluate(() => {
      const target = WaffleNavHost.canvas(), canvas = Object.assign(document.createElement("canvas"), {width:target.width, height:target.height}), ctx = canvas.getContext("2d");
      return [100, 1500].map(n => {
        const at = i => [i % 50, Math.floor(i / 50)], items = Array.from({length:n}, (_, i) => [
          {id:"t" + i, kind:"track", net:"GND", layer:"F.Cu", width:.2, points:[at(i), [at(i)[0] + .8, at(i)[1] + .4]]},
          {id:"v" + i, kind:"via", net:"GND", x:at(i)[0], y:at(i)[1], diameter:.6, drill:.3},
          ...(i % 10 ? [] : [{id:"p" + i, kind:"polygon", net:"GND", layer:"F.Cu", points:[[0, 0], [1, 0], [1, 1], [0, 1]].map(q => [at(i)[0] + q[0], at(i)[1] + q[1]])}])]).flat();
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

    // A pour is marked by its outline only, and the tag of a net stands on the longest of its tracks that is in view.
    const net = await page.evaluate(() => {
      const box = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], s = 10, items = [
        {id:"pour", kind:"polygon", net:"GND", layer:"F.Cu", points:box(5, 5, 20, 20)}, {id:"cut", kind:"polygon", net:"GND", cutout:true, layer:"F.Cu", points:box(30, 5, 8, 8)},
        ...Array.from({length:80}, (_, i) => ({id:"far" + i, kind:"track", net:"GND", layer:"F.Cu", width:.2, points:[[200, i], [260, i]]})),
        {id:"short", kind:"track", net:"GND", layer:"F.Cu", width:.2, points:[[30, 30], [32, 30]]}, {id:"near", kind:"track", net:"GND", layer:"F.Cu", width:.2, points:[[10, 40], [30, 40]]}];
      const doc = {...WaffleNavHost.doc(), id:"pours", items}, canvas = Object.assign(document.createElement("canvas"), {width:450, height:450}), ctx = canvas.getContext("2d", {willReadFrequently:true});
      ctx.setTransform(s, 0, 0, s, 0, 0);
      const {fillText} = CanvasRenderingContext2D.prototype;
      let tag = null;
      CanvasRenderingContext2D.prototype.fillText = function (...a) { const m = this.getTransform(); tag = [m.e / s, m.f / s]; return fillText.apply(this, a); };
      WaffleAgentOverlay.setInspectionHalo({docId:doc.id, net:"GND", label:"GND"});
      try { WaffleAgentOverlay.paint(ctx, {scale:s, dpr:1, worldToScreen:q => [q[0] * s, q[1] * s], worldViewport:() => [0, 0, 45, 45]}, doc); }
      finally { CanvasRenderingContext2D.prototype.fillText = fillText; WaffleAgentOverlay.clearInspectionHalo(); }
      const on = (x, y) => ctx.getImageData(x * s - 1, y * s - 1, 3, 3).data.some((v, i) => i % 4 === 3 && v);
      return {edge:on(5, 12), middle:on(15, 15), cutout:on(30, 9), tag};
    });
    assert.deepEqual({...net, tag:null}, {edge:true, middle:false, cutout:false, tag:null});
    assert.ok(net.tag && Math.abs(net.tag[1] - 40) < 5 && net.tag[0] > 5 && net.tag[0] < 35, "the tag of the net is at " + net.tag);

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

    // What an agent had drafted when it was stopped can still be applied. What it drafted beside a tool of its own is not taken.
    const outcome = () => page.evaluate(() => { const t = WaffleAskUI.turns.at(-1); return [t.status, t.code, t.proposal, t.result?.proposal?.steps.length]; });
    await page.evaluate(() => WaffleAskUI.newThread());
    await input.fill("Change them, Stay.");
    await input.press("Enter");
    await page.waitForFunction(n => WaffleAskUI.turns.at(-1)?.reads.filter(r => r.state === "done").length === n, edits.length);
    await input.press("Escape");
    const steps = (await outcome())[3];
    assert.deepEqual(await outcome(), ["failed", "cancelled", "pending", steps]);
    assert.ok(steps > 1);
    assert.match(await view.locator(".ui-exchange").last().textContent(), /Stopped\..*What it had drafted until then is suggested below\./s);
    await change.locator(".agent-apply").click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    assert.doesNotMatch(await view.locator(".ui-exchange").last().textContent(), /is suggested below/);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await input.fill("Shell first.");
    await input.press("Enter");
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).status === "failed");
    assert.deepEqual(await outcome(), ["failed", "foreign_tool", undefined, undefined]);
    assert.match(await view.locator(".ui-exchange").last().textContent(), /used a tool of its own/);
    // A program that is another than the one the user connected: connected again there, the question goes out once more.
    await page.evaluate(() => { globalThis.agentDrift = true; });
    await input.fill("Hello.");
    await input.press("Enter");
    await view.getByRole("button", {name:"Connect again…"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).status === "answered");
    assert.deepEqual(await page.evaluate(() => WaffleAskUI.turns.slice(-2).map(t => [t.prompt, t.code])), [["Hello.", "binary_drift"], ["Hello.", undefined]]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

// A suggestion in steps, as an agent's draft hands it over (agent-steps.js): the ticks, the preview on the canvas, an edit of the user
// beside it and one against it, and what is applied is one step of Undo. The steps are written by hand here.
async function stepsWalk(browser, profile, shots) {
  const shot = (page, name) => H.shot(page, shots && path.join(shots, profile.name), name, "body");
  const {page, errors} = await H.openDemo(browser, profile, []);
  try {
    await page.evaluate(agentHost, {});
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleAskUI"); await WaffleAskUI.open();
      const h = WaffleNavHost, P = WaffleProposal, live = h.project(), steps = [], of = (p, kind) => p.documents.find(d => d.kind === kind), named = (d, ref) => d.items.find(i => i.kind === "part" && i.ref === ref);
      let now = Waffle.clone(live);
      const step = (tool, title, change) => { const next = Waffle.clone(now); change(of(next, "pcb"), of(next, "schematic")); steps.push({id:"s" + steps.length, tool, title, needs:[], ops:P.diff(now, next)}); now = next; };
      step("move_parts", "Move C1", board => { const part = named(board, "C1"); part.x += 3; part.y -= 2; });
      step("route_connection", "Route FILTER", board => {
        const old = board.items.findIndex(i => i.kind === "track" && i.net === "FILTER"), [track] = board.items.splice(old, 1), [a, b] = [track.points[0], track.points.at(-1)], middle = [a[0], b[1]];
        board.items.push({...track, id:"step-1", points:[a, middle]}, {...track, id:"step-2", points:[middle, b]}, {id:"step-3", kind:"via", net:"FILTER", x:middle[0], y:middle[1], diameter:.6, drill:.3});
      });
      step("set_values", "Widen VDD", board => { board.items.find(i => i.kind === "track" && i.net === "VDD").width = .6; });
      step("set_values", "Set R2 to 220 Ω", (board, sheet) => { named(sheet, "R2").value = "220 Ω"; });
      const proposal = WaffleAgentSteps.suggestion({steps}, live, {tool:"agent.claude-code", summary:"Agent"});
      WaffleAskUI.turns.push({prompt:"Shorten FILTER.", kind:"local", provider:"claude-code", providerLabel:"Claude Code", status:"answered", context:"Sensor board", reads:[], artifacts:[],
        result:{status:"answered", text:"C1 sits closer to its pin, so FILTER is shorter.", citations:[], proposal, proposalRevision:h.revision()}, proposal:"pending", proposalBaseRevision:h.revision()});
      await WaffleAskUI.refresh();
    });
    const view = page.locator('[data-tool-surface="agent"]'), input = view.locator("textarea"), change = view.locator(".agent-change"), bar = page.locator(".agent-preview-bar"), row = name => change.locator(".agent-change-row", {hasText:name}).first();
    const words = async at => (await at.textContent()).replaceAll("\u00a0", " "), ends = () => change.locator(".agent-change-row > :last-child").allTextContents(), ticks = () => change.locator(".agent-change-row input").evaluateAll(all => all.map(i => Number(i.checked)).join(""));
    const edit = change => page.evaluate(([key, value]) => { const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb"), item = board.items.find(i => i.kind === "track" && i.net === key);
      h.edit(() => { item.width = value; }, "Set width"); }, change);
    await change.waitFor();
    assert.equal(await words(change.locator(".ui-section-title")), "Move C1 3.6 mm, VDD tracks to 0.6 mm, R2 100 Ω to 220 Ω, 1 more change");
    assert.deepEqual([await ticks(), await ends()], ["1111", ["", "0.48→0.60 mm", "", "100→220 Ω"]]);
    assert.equal(await row("Reroute FILTER").locator(".ui-row-detail").textContent(), "Adds 2 tracks and 1 via (5.1 mm), removes 1 track");
    // A new part tells what it is and its nets: not again the letters of its designator, nor its one net where that has a row of its own.
    assert.deepEqual(await page.evaluate(() => {
      const live = WaffleNavHost.project(), now = Waffle.clone(live), board = now.documents.find(d => d.kind === "pcb"), track = board.items.find(i => i.kind === "track" && i.net === "VDD");
      for (const [ref, def, value, pinNets] of [["TP1", "std-tp", "TP", {1:"VDD"}], ["TP2", "std-tp", "TP", {1:"GND"}], ["C9", "std-c", "1 µF", {1:"VDD", 2:"GND"}]]) board.items.push({id:"new-" + ref, kind:"part", ref, def, value, pinNets, x:5, y:5, angle:0});
      board.items.push({...track, id:"new-track"});
      const proposal = WaffleAgentSteps.suggestion({steps:[{id:"s1", tool:"update_board", title:"Update", needs:[], ops:WaffleProposal.diff(live, now)}]}, live);
      return WaffleAgentView.describe(proposal, live).groups.flatMap(g => g.rows).map(r => [r.title, r.detail.replace(/, [\d.]+ mm long/, "")]);
    }), [["Add TP1", "Test point"], ["Add TP2", "Test point on GND"], ["Add C9", "1 µF on VDD and GND"], ["Route VDD", "1 track"]]);
    // The rules are checked for exactly the ticked steps, on the design as it is.
    const problems = change.locator(".agent-change-problems"), checked = async () => { await page.waitForFunction(() => /(\d|No) new problem/.test(document.querySelector(".agent-change-problems")?.textContent)); return words(problems); };
    assert.match(await checked(), /^\d+ new problems: a short between track FILTER and C1, a short between via GND and C1 \(\d+\), an open connection between C1 and U1 \(\d+\) and \d+ more\./);
    assert.match(await words(bar), /\. \d+ new problems\./);
    assert.equal(await bar.locator(".ui-dot").getAttribute("data-tone"), await problems.locator(".ui-dot").getAttribute("data-tone"));
    // Of two pins of one part it is said which they are.
    assert.equal(await page.evaluate(() => WaffleAgentView.newProblems({introduced:{total:1, items:[{type:"layout.unrouted", severity:"warning", title:"Net GND between U1.2 and U1.4", objects:[{id:"a", name:"U1"}, {id:"a", name:"U1"}]}]}, resolved:0, complete:true})), "1 new problem: Net GND between U1.2 and U1.4.");
    await problems.getByRole("button", {name:"C1 and U1"}).click();
    await page.waitForFunction(() => WaffleNavHost.selection().length === 2);
    await page.evaluate(() => { WaffleNavHost.select([]); WaffleNavHost.act("fit"); });
    await shot(page, "14-steps");
    // Taking a step away takes what was built on it, on the card and on the canvas.
    await row("Move C1").locator("input").uncheck();
    assert.deepEqual([await ticks(), (await ends()).slice(0, 2)], ["0101", ["Left out", "0.48→0.60 mm"]]);
    assert.equal(await row("Reroute FILTER").locator(":scope > :last-child").textContent(), "Needs “Move C1 3.6 mm”");
    assert.match(await words(bar), /Preview of 2 of 4 changes\. VDD tracks to 0\.6 mm, R2 100 Ω to 220 Ω/);
    assert.equal(await page.evaluate(() => { const {proposal, enabledOpIds} = WaffleAgentOverlay.state().preview; return proposal.steps.map(s => Number(s.ops.every(n => enabledOpIds.has(n)))).join(""); }), "0110");
    // R2 changes on the sheet only, so the board is out of step with it: a problem of the app's own list.
    await page.waitForFunction(() => /^1 new problem/.test(document.querySelector(".agent-change-problems").textContent));
    assert.equal(await words(problems), "1 new problem: Out of sync at R2.");
    assert.equal(await problems.locator(".ui-dot").getAttribute("data-tone"), "warning", "marked by how bad it is");
    await row(/^R2/).locator("input").uncheck();
    await problems.getByText("No new problems.").waitFor();
    await row(/^R2/).locator("input").check();
    await shot(page, "15-steps-left-out");
    await row("Reroute FILTER").locator("input").check();
    assert.equal(await ticks(), "1111");
    await row("VDD").hover();
    assert.ok(await page.evaluate(() => { const {proposal, focused} = WaffleAgentOverlay.state().preview; return String(focused) === String(proposal.steps[1].ops); }), "the row that is pointed at stands out on the canvas");
    // Its views go to what a row changes, on the sheet and on the board beside it, once the user rests on it. After it they are back.
    await page.evaluate(() => WaffleNavHost.act("split-counterpart"));
    await page.waitForFunction(() => WaffleNavHost.panes().length === 2);
    // The tabs that come above the first canvas move it, and its artwork with it: the marks are drawn on the canvas itself.
    await page.waitForFunction(() => WaffleNavHost.panes().every(({view, canvas}) => { const at = view.measured(); return at.left === canvas.offsetLeft && at.top === canvas.offsetTop; }));
    // The hint about the split keeps off the view, and with nothing selected the split shows a document of the suggestion.
    const [hint, field] = await page.evaluate(() => { WaffleToast.show("Click a part to find it in the schematic. Follow: on (toggle on the pane strip)", {ms: 200}); return [".ui-toast", "[data-tool-surface=agent]"].map(q => document.querySelector(q).getBoundingClientRect().toJSON()); });
    assert.ok(hint.width && hint.left > 0 && hint.right <= field.left, "it stands beside it: " + JSON.stringify([hint, field]));
    assert.deepEqual(await page.evaluate(() => WaffleAgentOverlay.changed().map(id => WaffleNavHost.docById(id).kind).sort()), ["pcb", "schematic"]);
    const afar = () => page.evaluate(() => { for (const {view} of WaffleNavHost.panes()) { const c = view.camera(); WaffleSplitFollow.stay(); view.restoreCamera({...c, cx:c.cx + 4000}); } });
    const sees = refs => page.evaluate(refs => { const h = WaffleNavHost; return new Promise(done => setTimeout(done, 700)).then(() => h.panes().map(p => { const d = h.docById(p.docId), item = d.items.find(i => i.ref === refs[d.kind]);
      return [d.kind, WaffleSplitFollow.inView(WaffleNavCommon.itemBox(d, h.defs(), item), p.view.camera(), p.canvas.clientWidth, p.canvas.clientHeight, d.kind, 0)].join(" "); }).sort()); }, refs);
    const parts = {pcb:"C1", schematic:"R2"}, none = ["pcb false", "schematic false"];
    await afar();
    await row("Move C1").hover();
    assert.deepEqual(await sees(parts), ["pcb true", "schematic false"]);
    await row(/^R2/).hover();
    assert.deepEqual(await sees(parts), ["pcb true", "schematic true"], "the views stay while the user reads on");
    await input.hover();
    assert.deepEqual(await sees(parts), none);
    // Focus that comes back moves nothing; Show on canvas goes to all of it, and stays.
    await row("Move C1").locator("input").focus();
    assert.deepEqual(await sees(parts), none);
    await change.getByRole("button", {name:"Hide preview"}).click();
    await change.getByRole("button", {name:"Show preview"}).click();
    await input.hover();
    assert.deepEqual(await sees(parts), ["pcb true", "schematic true"]);
    await shot(page, "15-steps-split");
    await page.evaluate(() => WaffleNavHost.act("split-close"));
    // On a document without a change the button goes to one, and it says so as soon as the document changes.
    const front = await page.evaluate(() => { const h = WaffleNavHost, p = h.project(), id = h.currentId(); h.edit(() => { p.documents.push({...structuredClone(p.documents.find(d => d.kind === "schematic")), id:"aside", name:"Aside", items:[]}); }, "Add a sheet"); return id; });
    for (const press of [false, true]) {
      await page.evaluate(id => WaffleNavHost.selectDocument(id), "aside");
      await change.getByRole("button", {name:"Show on canvas"}).waitFor();
      if (press) await change.getByRole("button", {name:"Show on canvas"}).click(); else await page.evaluate(id => WaffleNavHost.selectDocument(id), front);
      await change.getByRole("button", {name:"Hide preview"}).waitFor();
    }
    await page.evaluate(id => { const h = WaffleNavHost; h.act("undo"); return h.selectDocument(id); }, front);
    // The user goes on working: what is beside the suggestion leaves it be, and what is against a step takes that step only.
    await edit(["VIN", .9]);
    await page.waitForTimeout(250);
    assert.deepEqual([await ticks(), await page.evaluate(() => WaffleAskUI.turns.at(-1).proposal)], ["1111", "pending"]);
    await edit(["VDD", .8]);
    await change.getByText("No longer fits").waitFor();
    assert.deepEqual([await ticks(), await row("VDD").locator("input").isDisabled(), await change.locator(".agent-apply").textContent()], ["1011", true, "Apply 3 changes"]);
    await shot(page, "16-step-out-of-date");
    await change.getByRole("button", {name:"Review…"}).click();
    const review = page.locator("dialog[open]");
    await review.waitFor();
    assert.deepEqual([(await review.locator(".ui-section-title").allTextContents()).map(s => s.replaceAll("\u00a0", " ")), await review.locator(".is-primary").textContent()],
      [["Move C1 3.6 mm", "R2 100 Ω to 220 Ω", "Reroute FILTER"], "Apply 3 changes"], "the review is of what is chosen");
    await shot(page, "17-steps-review");
    await review.getByRole("button", {name:"Cancel"}).click();
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => document.querySelectorAll(".agent-change-row input:checked").length === 4);
    // What the user locks is not moved, and the card says so: a while before Apply, right before it, and until it is unlocked.
    const lock = (refs, on, apply) => page.evaluate(([refs, on, apply]) => { const h = WaffleNavHost, all = h.project().documents.flatMap(d => d.items).filter(i => refs.includes(i.ref));
      h.edit(() => { for (const i of all) if (on) i.locked = true; else delete i.locked; }, "Lock"); if (apply) document.querySelector(".agent-apply").click(); return all.map(i => [i.id, i.x]); }, [refs, on, apply]);
    const places = () => page.evaluate(() => WaffleNavHost.project().documents.flatMap(d => d.items).filter(i => i.ref === "C1").map(i => [i.id, i.x]));
    await lock(["C1"], true);
    await row("Move C1").getByText("C1 is locked").waitFor();
    assert.deepEqual([await ticks(), await row("Move C1").locator("input").isDisabled(), await change.locator(".agent-apply").textContent()], ["0101", true, "Apply 2 changes"]);
    await shot(page, "17-step-locked");
    await lock(["C1"], false);
    await page.waitForFunction(() => document.querySelectorAll(".agent-change-row input:checked").length === 4);
    const stood = await lock(["C1"], true, true);
    await row("Move C1").getByText("C1 is locked").waitFor();
    assert.deepEqual([await places(), await page.evaluate(() => WaffleAskUI.turns.at(-1).proposal)], [stood, "pending"], "a locked part stays where it is");
    await lock(["C1"], false);
    await page.waitForFunction(() => document.querySelectorAll(".agent-change-row input:checked").length === 4);
    // A dialog that asks the agent makes way for it. Where the one who asked has gone meanwhile, nothing is put in the field.
    await page.evaluate(() => WaffleNavHost.act("component-stress"));
    await page.locator("dialog[open]").getByRole("button", {name:"Ask agent"}).click();
    await page.waitForFunction(() => !document.querySelector("dialog[open]") && /^Review the component stress analysis/.test(document.querySelector("[data-tool-surface=agent] textarea").value));
    await input.fill("");
    await page.evaluate(() => WaffleNavCommon.askAgent(WaffleNavHost, {prompt:"too late"}, () => false));
    assert.equal(await input.inputValue(), "");
    // Another project in front takes nothing of a suggestion that waits: the view stays open over both, and opens at the question.
    const away = async () => {
      await page.evaluate(async () => { const h = WaffleNavHost, id = h.activeProjectId(); await h.openProject(Waffle.project("Other", []), {forceNewSlot:true, dirty:false}); await h.activateProject(id); });
      await change.waitFor();
      await page.evaluate(() => WaffleAskUI.close());
      await page.getByRole("button", {name:"Agent", exact:true}).first().click();
      await change.waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.localName), "textarea");
    };
    await row("VDD").locator("input").uncheck();
    await away();
    assert.deepEqual([await ticks(), await page.evaluate(() => WaffleAskUI.turns.at(-1).proposal)], ["1011", "pending"]);
    await row("VDD").locator("input").check();
    // An edit right before Apply is seen, too: nothing is applied that the card did not show.
    const before = await page.evaluate(() => { const h = WaffleNavHost, item = h.project().documents.find(d => d.kind === "pcb").items.find(i => i.net === "VDD" && i.kind === "track");
      h.edit(() => { item.width = .8; }, "Set width"); document.querySelector(".agent-apply").click(); return JSON.stringify(h.project()); });
    await change.getByText("No longer fits").waitFor();
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.project())), before);
    // What is applied is told, with what was left out, and one Undo takes all of it back.
    await change.getByRole("button", {name:"Apply 3 changes"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    assert.match(await words(change), /3 changes applied as one step\. Left out: VDD tracks to 0\.6 mm\./);
    assert.equal(await page.evaluate(() => { const d = WaffleNavHost.project().documents, board = d.find(x => x.kind === "pcb"); return board.items.filter(i => /^step-/.test(i.id)).length + d.find(x => x.kind === "schematic").items.find(i => i.ref === "R2").value; }), "3220 Ω");
    await away();
    await change.locator("summary").click();
    await shot(page, "18-steps-applied");
    await change.getByRole("button", {name:"Undo"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "undone");
    assert.deepEqual(await page.evaluate(() => JSON.parse(JSON.stringify(WaffleNavHost.project()))), JSON.parse(before), "one Undo takes it back");

    // Another suggestion. What only the design itself can refuse leaves it as it is, with the reason, until other ticks are tried.
    const suggest = (make, text = "Here it is.") => page.evaluate(async ([source, text]) => {
      const h = WaffleNavHost, live = h.project(), steps = [];
      let now = Waffle.clone(live);
      new Function("step", source)((title, change) => { const next = Waffle.clone(now); change(next.documents.flatMap(d => d.items), next); steps.push({id:"s" + steps.length, tool:"set_values", title, needs:[], ops:WaffleProposal.diff(now, next)}); now = next; });
      const proposal = WaffleAgentSteps.suggestion({steps}, live, {tool:"agent.claude-code", summary:"Agent"});
      WaffleAskUI.turns.push({prompt:"Again.", kind:"local", provider:"claude-code", providerLabel:"Claude Code", status:"answered", context:"Sensor board", reads:[], artifacts:[],
        result:{status:"answered", text, citations:[], proposal, proposalRevision:h.revision()}, proposal:"pending", proposalBaseRevision:h.revision()});
      await WaffleAskUI.refresh();
      return proposal.steps.map(s => s.needs);
    }, [make, text]);
    const last = view.locator(".agent-change").last(), box = n => last.locator(".agent-change-row input").nth(n);
    // A part that is only suggested is a link already: it leads to its place on the preview.
    await suggest(`step("Place R77", (all, next) => { const sheet = next.documents.find(d => d.kind === "schematic"), like = sheet.items.find(i => i.ref === "R1"); sheet.items.push({...like, id:"r77", ref:"R77", x:like.x + 400, pinNets:{}}); });`, "R77 is new.");
    const cameraX = () => page.evaluate(() => WaffleNavHost.view().camera().cx), was = await cameraX();
    await view.getByRole("button", {name:"R77", exact:true}).click();
    await page.waitForFunction(cx => WaffleNavHost.doc().kind === "schematic" && WaffleNavHost.view().camera().cx !== cx, was);
    await page.evaluate(() => { WaffleAskUI.turns.pop(); return WaffleAskUI.refresh(); });
    assert.deepEqual(await suggest(`for (const [from, to] of [["R1", "R9"], ["R2", "r1"]]) step("Rename " + from, all => { for (const i of all) if (i.ref === from) i.ref = to; });`), [[]], "parts that hand on a name are one row");
    await box(0).uncheck();
    assert.deepEqual([await last.getByRole("button", {name:"Review…"}).isDisabled(), await last.locator(".agent-apply").isDisabled()], [true, true]);
    await page.evaluate(() => { const {proposal} = WaffleAskUI.turns.at(-1).result, [row] = proposal.steps; proposal.steps = ["R1", "R2"].map(ref => ({...row, title:"Rename " + ref, ops:row.ops.filter(n => proposal.ops[n].before === ref)})); WaffleAskUI.turns.at(-1).enabledOps = new Set(); });
    await page.evaluate(() => { const [turn] = WaffleAskUI.turns.splice(-1); return WaffleAskUI.refresh().then(() => { WaffleAskUI.turns.push({...turn}); return WaffleAskUI.refresh(); }); }); // drawn anew
    await box(1).check();
    await last.locator(".agent-apply").click();
    await last.locator(".ui-notice", {hasText:"Not applied."}).getByText("Designator r1 is already used").waitFor();
    assert.equal(await page.evaluate(() => WaffleAskUI.turns.at(-1).proposal + document.activeElement.classList.contains("agent-apply")), "pendingtrue");
    await shot(page, "19-step-refused");
    await box(0).check();
    assert.equal(await last.getByText("Not applied.").count(), 0);
    // With nothing left that fits it still says what it was, and it comes back with the last lock.
    const everything = await words(last.locator(".ui-section-title"));
    await page.evaluate(() => { const h = WaffleNavHost, all = h.project().documents.flatMap(d => d.items).filter(i => ["R1", "R2"].includes(i.ref)); h.edit(() => { all.forEach((i, n) => { i.ref = "X" + n; }); }, "Rename"); });
    await last.getByText("Out of date.").waitFor();
    assert.equal(await words(last.locator("summary")), everything);
    await shot(page, "20-steps-all-out-of-date");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await last.locator(".agent-apply").waitFor();
    // Two that wait: an edit takes back what either card says of problems, and both are looked at again.
    await suggest(`step("Move C1", (all, next) => { const board = next.documents.find(d => d.kind === "pcb").items, at = ref => board.find(i => i.ref === ref); at("C1").x = at("U1").x; at("C1").y = at("U1").y; });`);
    const lines = () => page.waitForFunction(() => { const all = [...document.querySelectorAll(".agent-change-problems")]; return all.length === 2 && all.every(e => /(\d|No) new problem|Not checked/.test(e.textContent)); });
    await lines();
    await edit(["GND", .7]);
    await page.waitForFunction(() => { const all = [...document.querySelectorAll(".agent-change-problems")]; return all.length === 2 && all.every(e => !/(\d|No) new problem|Not checked/.test(e.textContent)); }, null, {polling:20});
    await lines();
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await lines();
    // What it brings along is told in the receipt as well.
    const brings = (await words(last.locator(".agent-change-problems"))).match(/^\d+ new problems?/)[0];
    await last.locator(".agent-apply").click();
    await last.locator('.ui-notice[data-tone="warning"]', {hasText:"1 change applied as one step. " + brings + "."}).waitFor();
    await last.getByRole("button", {name:"Undo"}).click();
    await last.getByText("Undone.").waitFor();

    // Another library part is one choice with its value and its order number, and the review names it as it is ordered, not by its ID.
    await suggest(`step("Change C1", (all, next) => { next.library.push({...Waffle.clone(next.library.find(d => d.id === all.find(i => i.ref === "C1").def)), id:"cap-22n", name:"C 22n", parameters:{MPN:"CL10B223KB8"}}); for (const i of all) if (i.ref === "C1") Object.assign(i, {value:"22 nF", def:"cap-22n"}); });`);
    assert.equal(await words(last.locator(".agent-change-row")), "C1Part number CL10B223KB810→22 nF");
    await last.getByRole("button", {name:"Review…"}).click();
    const listed = page.locator("dialog[open].intel-review-dialog");
    assert.match(await words(listed), /Library part.*CL10B223KB8/); assert.doesNotMatch(await words(listed), /cap-22n|std-c/);
    await listed.getByRole("button", {name:"Cancel"}).click();
    // One that a later answer took back says so.
    await suggest(`step("Set R1 to 1k", all => { for (const i of all) if (i.ref === "R1") i.value = "1k"; });`);
    await page.evaluate(() => { WaffleAskUI.turns.at(-1).proposal = "withdrawn"; return WaffleAskUI.refresh(); });
    await last.getByText("A later answer took this suggestion back.").waitFor();
    // A variant with a value of its own goes on to show that one, and the row, the canvas and the receipt say so.
    await page.evaluate(() => WaffleAskUI.newThread());
    await page.evaluate(async () => { const h = WaffleNavHost, V = await WaffleLazy.need("WaffleVariants"), board = h.project().documents.find(d => d.kind === "pcb"); await h.selectDocument(board.id);
      h.edit(p => { const made = V.create(h.project(), {name:"48V"}); V.setParts(h.project(), made.id, [V.keyOf(board.items.find(i => i.ref === "R1"))], {alternate:{value:"18k"}}); V.setActive(h.project(), made.id); }, "Variant"); });
    await suggest(`step("Set R1 to 20k", all => { for (const i of all) if (i.ref === "R1") i.value = "20k"; });`);
    const tag = () => page.evaluate(() => WaffleAgentOverlay.state().preview.tags.filter(Boolean).map(s => s.replaceAll("\u00a0", " "))), use = name => page.evaluate(name => { const h = WaffleNavHost, V = WaffleVariants; h.edit(() => { V.setActive(h.project(), V.list(h.project()).find(v => v.name === name)?.id ?? null); }, "Variant"); }, name);
    assert.match(await words(last.locator(".agent-change-row")), /48V keeps 18k/);
    assert.ok((await tag()).every(s => s.endsWith("20k (48V keeps 18k)")), JSON.stringify(await tag()));
    await use(null);
    await waitUntil(page, () => !document.querySelector(".agent-change-row").textContent.includes("keeps"));
    assert.ok((await tag()).every(s => s.endsWith("20k")));
    await use("48V");
    await last.getByText("48V keeps 18k").waitFor();
    // A released design takes nothing: its notice stands alone and the card says why. A new revision goes on with the conversation and what waits in it.
    const bars = () => page.locator(".agent-preview-bar").count(), floats = () => page.evaluate(() => [...document.querySelectorAll(".ui-notice[data-floating]")].filter(n => n.checkVisibility()).map(n => n.className.replace("ui-notice ", "")));
    await bar.waitFor();
    await page.evaluate(async () => { const h = WaffleNavHost, [R] = await WaffleLazy.need(["WaffleRevisions", "WaffleRevisionsUI"]); WaffleRevisionRecord.allow(() => h.edit(() => R.freeze(h.project(), {letter:"A"}), "Release", [{fields:["revision", "revisions", "releases"]}]), h.project()); });
    await page.locator(".revision-banner").waitFor();
    await waitUntil(page, () => document.querySelector(".agent-apply").disabled);
    assert.deepEqual([await floats(), await last.getByRole("button", {name:"Review…"}).isDisabled(), await last.locator(".agent-apply").getAttribute("data-variant"), await bars()], [["revision-banner"], true, "secondary", 0]);
    const reason = last.locator(".agent-change-problems p", {hasText:"Not checked for new problems."});
    await reason.waitFor();
    assert.ok(await reason.evaluate(p => p.scrollWidth <= p.clientWidth && getComputedStyle(p).whiteSpace !== "nowrap"), "the reason is read whole");
    await shot(page, "22-released", "body");
    await page.locator(".revision-banner").getByRole("button", {name:/^New revision/}).click();
    await bar.waitFor();
    await waitUntil(page, () => !document.querySelector(".agent-apply").disabled);
    assert.deepEqual([await floats(), await page.evaluate(() => WaffleAskUI.turns.map(t => t.proposal))], [["agent-preview-bar"], ["pending"]]);
    await shot(page, "23-new-revision", "body");
    await last.locator(".agent-apply").click();
    await last.getByText(/applied as one step\..* 48V keeps 18k for R1\./).waitFor();
    // An answer that runs is of the draft that it was asked about. It ends with that one, and stays with what it wrote.
    await input.fill("Hold, Half more.");
    await input.press("Enter");
    await view.locator(".ui-exchange:last-child", {hasText:"The first half"}).waitFor();
    await page.evaluate(() => WaffleNavHost.edit(() => { WaffleRevisions.newFrom(WaffleNavHost.project(), "A", {park:true}); }, "New revision", WaffleNavHost.touchedAll));
    await view.getByText("Stopped because another project or draft was opened.").waitFor();
    assert.deepEqual(await page.evaluate(() => WaffleAskUI.turns.map(t => [t.prompt, t.result.text])), [["Again.", "Here it is."], ["Hold, Half more.", "The first half"]]);
    // Of a change of two boards each has its own preview, and keeps it while the other is asked: a 3D view draws again only for a new one.
    assert.deepEqual(await page.evaluate(() => {
      const h = WaffleNavHost, O = WaffleAgentOverlay, one = h.project().documents.find(d => d.kind === "pcb"), two = {...Waffle.clone(one), id:"board-two", items:Waffle.clone(one.items).map(i => ({...i, id:"two-" + i.id}))};
      h.edit(p => { h.project().documents.push(two); }, "Two boards");
      const ops = [one, two].map(d => { const c = d.items.find(i => i.ref === "C1"); return {op:"set", target:"item", document:d.id, id:c.id, path:["x"], before:c.x, after:c.x + 3}; });
      O.setProposalPreview({format:"atrium-ai", version:2, ops}, null);
      const first = O.drafted(one), second = O.drafted(two), kept = O.drafted(one) === first && O.drafted(two) === second;
      O.clearProposalPreview(); const gone = O.drafted(one);
      h.act("undo");
      return [!!first && !!second && first !== second, kept, gone];
    }), [true, true, null]);

    // A large suggestion on a large board: a row that is pointed at or ticked answers at once.
    await page.evaluate(() => { const h = WaffleNavHost, doc = h.project().documents.find(d => d.kind === "pcb"), items = Array.from({length:50000}, (_, i) => ({id:"big-" + i, kind:"track", net:"BIG" + Math.floor(i % 200 / 10), layer:"Top", width:.2, points:[[i % 250, 40 + Math.floor(i / 250)], [i % 250 + .8, 40 + Math.floor(i / 250)]]}));
      h.edit(() => { doc.items.push(...items); }, "Add", [{doc, items:items.map(i => i.id), fields:[]}]); });
    await suggest(`for (let n = 0; n < 20; n++) step("Widen " + n, all => { for (const i of all) if (i.id.startsWith("big-") && Number(i.id.slice(4)) % 200 === n * 10) i.width = .3; });`);
    const cost = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".agent-change")].at(-1).querySelectorAll(".agent-change-row"), box = rows[3].querySelector("input");
      const time = run => { const at = performance.now(); run(); return performance.now() - at; };
      return {ops:WaffleAskUI.turns.at(-1).result.proposal.ops.length, enter:time(() => rows[3].dispatchEvent(new PointerEvent("pointermove"))), leave:time(() => rows[3].dispatchEvent(new PointerEvent("pointerleave"))), tick:time(() => box.click())};
    });
    console.log("  a row of " + cost.ops + " operations on 50,000 tracks: " + ["enter", "leave", "tick"].map(k => k + " " + cost[k].toFixed(1) + " ms").join(", "));
    assert.ok(cost.ops === 5000 && cost.enter < 50 && cost.leave < 50 && cost.tick < 150, JSON.stringify(cost));
    const lie = await last.locator(".agent-change-row").evaluateAll(rows => rows.map(row => row.getBoundingClientRect()).map(({top, bottom}) => [top, bottom]));
    assert.ok(lie.length === 20 && lie.every(([top], n) => !n || top >= lie[n - 1][1]), "no row lies over another: " + JSON.stringify(lie));
    // A long thread says from where on the agent gets the answers too.
    await page.evaluate(() => { WaffleAskUI.turns.push(...Array.from({length:50}, (_, i) => ({prompt:"Question " + i, kind:"local", provider:"claude-code", providerLabel:"Claude Code", status:"answered", context:"Sensor board", reads:[], artifacts:[],
      result:{status:"answered", text:"The long answer. ".repeat(200), citations:[]}}))); return WaffleAskUI.refresh(); });
    const edge = view.locator(".ui-exchange", {hasText:"Of what is above, the agent gets your questions, but no longer its answers."});
    await edge.waitFor();
    assert.deepEqual([await edge.count(), (await edge.innerText()).match(/Question \d+/)?.length], [1, 1]);
    await edge.getByText(/^Of what is above/).evaluate(line => line.scrollIntoView({block:"center"}));
    await shot(page, "21-record");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

async function folderWalk(browser) {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "waffle-agent-")), manifest = path.join(dir, "Board.waffle");
  fs.cpSync(path.join(H.ROOT, "mcp/examples/sensor-interface"), dir, {recursive:true});
  const host = folderHost(browser, {url:pathToFileURL(path.join(H.ROOT, "app/index.html")).href});
  host.pick(manifest);
  const open = async s => { await s.page.evaluate(() => { void WaffleNavHost.act("open"); }); await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject(); return f && f.hasPresented(f.activeId); }); };
  const values = page => page.evaluate(async () => { await WaffleNavHost.requireProjectClosure({purpose:"project"}); return WaffleNavHost.project().documents.map(d => d.items.find(i => i.ref === "C1").value); });
  try {
    const gate = host.hold("Sensor board.wpcb"), s = await host.session(), {page} = s, view = page.locator('[data-tool-surface="agent"]'), input = view.locator("textarea");
    await open(s);
    await page.evaluate(agentHost, {edits:[{document_id:"pcb", id:"C1", part:true, field:"value", value:"270 pF"}, {document_id:"sch", id:"C1", part:true, field:"value", value:"270 pF"}]});
    await page.evaluate(async () => { await WaffleLazy.need("WaffleAskUI"); await WaffleAskUI.open(); await WaffleAskUI.refresh(); });

    // A question is asked of the whole project: not before each of its documents is there. One that is closed before that is never asked.
    for (const n of [1, 2]) {
      await input.fill("Change them.");
      await input.press("Enter");
      await view.locator(".ui-status-line", {hasText:"Loading the project…"}).waitFor();
      if (n === 1) await page.evaluate(async () => { WaffleAskUI.close(); await WaffleAskUI.open(); });
    }
    assert.equal(await page.evaluate(() => globalThis.agentAsked), undefined);
    gate.release();
    await view.locator(".agent-change").waitFor();
    assert.deepEqual(await page.evaluate(() => [agentAsked, WaffleAskUI.turns.map(t => t.code)]), [["Change them."], ["cancelled", undefined]]);

    const was = await values(page), now = was.map(() => "270 pF"), state = () => page.evaluate(() => WaffleAskUI.turns.at(-1).proposal);
    await view.getByRole("button", {name:/^Apply/}).last().click();
    await waitUntil(page, async () => WaffleAskUI.turns.at(-1).proposal !== "pending");
    assert.deepEqual([await state(), await values(page)], ["applied", now], "a change of a saved folder is applied");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.deepEqual([await state(), await values(page)], ["undone", was]);
    await page.evaluate(() => WaffleNavHost.act("redo"));
    assert.deepEqual([await state(), await values(page)], ["applied", now]);
    await page.evaluate(() => WaffleNavHost.act("save-all"));
    await page.waitForFunction(() => !WaffleNavHost.folderProject().dirty);
    const again = await host.session();
    await open(again);
    assert.deepEqual(await values(again.page), now, "it is in the files");
    await again.close();

    // What the agent reads on the board is marked on the sheet and in 3D too, and opening the sheet ends neither the mark nor the question.
    const marked = () => page.evaluate(() => WaffleNavHost.project().documents.map(d => WaffleAgentOverlay.marked(d).map(id => d.items.find(i => i.id === id).ref).join()));
    await input.fill("Hold on while you look.");
    await input.press("Enter");
    await page.waitForFunction(() => agentAsked.at(-1).startsWith("Hold"));
    await page.evaluate(async () => { await WaffleNavHost.selectDocument("pcb"); agentCall("inspect_component", {component_id:"U1"}); });
    await page.waitForFunction(() => WaffleAgentOverlay.state().halo);
    await page.evaluate(() => WaffleNavHost.selectDocument("sch"));
    assert.deepEqual([await marked(), await page.evaluate(() => WaffleAskUI.turns.at(-1).status)], [["U1", "U1"], "working"]);
    await page.evaluate(() => endAgentTurn());

    // A name that the pointer rests on brings its object into view, and leaving it brings the view back. A click goes there to stay.
    await input.fill("Stream it");
    await input.press("Enter");
    await page.waitForFunction(() => globalThis.agentStream && agentAsked.at(-1) === "Stream it");
    await page.evaluate(() => { const said = "C1 filters `VDD`, not `C999`."; agentStream.block(said); agentStream.end(said); });
    await view.getByRole("button", {name:"VDD", exact:true}).last().waitFor(); // a name written as code is a name, too
    assert.deepEqual(await view.locator(".ui-exchange").last().locator(".ui-code").allTextContents(), ["C999"]);
    const name = view.getByRole("button", {name:"C1", exact:true}).last(), camera = () => page.evaluate(() => { const {cx, cy, scale} = WaffleNavHost.panes().find(p => p.active).view.camera(); return [cx, cy, scale].map(n => +n.toFixed(4)); });
    const seen = () => page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), p = h.panes().find(o => o.active), r = p.canvas.getBoundingClientRect(); return WaffleSplitFollow.inView(WaffleNavCommon.itemBox(d, h.defs(), d.items.find(i => i.ref === "C1")), p.view.camera(), r.width, r.height, d.kind); });
    await page.evaluate(() => { const v = WaffleNavHost.panes().find(p => p.active).view, c = v.camera(); v.restoreCamera({...c, cx:c.cx + 4000}); });
    const home = await camera();
    assert.equal(await seen(), false);
    await name.hover();
    await waitUntil(page, async () => WaffleSplitFollow.inView(WaffleNavCommon.itemBox(WaffleNavHost.doc(), WaffleNavHost.defs(), WaffleNavHost.doc().items.find(i => i.ref === "C1")), WaffleNavHost.panes().find(p => p.active).view.camera(), 600, 400, "schematic"));
    await input.hover();
    await page.waitForFunction(cx => Math.abs(WaffleNavHost.panes().find(p => p.active).view.camera().cx - cx) < .01, home[0]);
    assert.deepEqual(await camera(), home, "the view is back where it was");
    await name.click();
    await page.waitForFunction(() => WaffleNavHost.selection().length === 1);
    await waitUntil(page, async () => WaffleAgentOverlay.state().halo?.itemIds.length === 1);
    await waitUntil(page, async () => !WaffleSplitFollow.gliding(WaffleNavHost.panes().find(p => p.active).view));
    assert.equal(await seen(), true);
    assert.ok(await page.evaluate(() => { const {view, canvas} = WaffleNavHost.panes().find(p => p.active); return Math.min(canvas.clientWidth, canvas.clientHeight) / view.camera().scale >= WaffleSplitFollow.MIN_SPAN.schematic - .01; }), "with what is around it");
    await page.evaluate(() => { const v = WaffleNavHost.panes().find(p => p.active).view, c = v.camera(); v.restoreCamera({...c, cx:c.cx + 3}); });
    const there = await camera();
    await name.click();
    await page.waitForTimeout(700);
    assert.deepEqual(await camera(), there, "what is in view already stays where it is");

    // Only the user's own way to a name moves the view: not the focus that a palette gives back, nor a list that opens as they type.
    const still = () => page.evaluate(() => new Promise(done => setTimeout(done, 600))).then(camera); // longer than a name is rested on
    const away = async () => { await page.evaluate(() => { const v = WaffleNavHost.panes().find(p => p.active).view, c = v.camera(); v.restoreCamera({...c, cx:c.cx + 4000}); }); return camera(); };
    await page.mouse.move(5, 5);
    let place = await away();
    await page.keyboard.press("ControlOrMeta+Shift+P");
    await page.locator(".palette input, dialog[open] input").first().waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.textContent === "C1");
    assert.deepEqual(await still(), place, "the focus that comes back moves nothing");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await waitUntil(page, async () => WaffleSplitFollow.placeOf(WaffleNavHost.view()).cx !== WaffleNavHost.view().camera().cx);
    await input.focus();
    await input.fill("Look at @");
    assert.deepEqual(await still(), place, "the way back, and typing moves nothing");
    const gap = await page.evaluate(() => document.querySelector(".ui-composer").getBoundingClientRect().top - document.getElementById("agent-mention-list").getBoundingClientRect().bottom);
    assert.ok(gap >= 0 && gap < 8, "the list stands on the composer: " + gap);
    await input.press("ArrowDown");
    await waitUntil(page, async () => WaffleSplitFollow.placeOf(WaffleNavHost.view()).cx !== WaffleNavHost.view().camera().cx);
    await input.press("Escape");
    assert.deepEqual(await still(), place);
    await input.fill("");
    // The place is not lost with the panel closed or another document opened while the view is there. A click opens no other
    // document where the open one has the object, in an answer as in a widget, and a name that is nowhere says so.
    await name.hover();
    await waitUntil(page, async () => WaffleSplitFollow.placeOf(WaffleNavHost.view()).cx !== WaffleNavHost.view().camera().cx);
    await page.evaluate(() => WaffleAskUI.close());
    assert.deepEqual(await still(), place);
    await page.mouse.move(5, 5);
    await page.evaluate(() => WaffleAskUI.open());
    await name.hover();
    await waitUntil(page, async () => WaffleSplitFollow.placeOf(WaffleNavHost.view()).cx !== WaffleNavHost.view().camera().cx);
    await page.evaluate(() => WaffleNavHost.selectDocument("pcb"));
    await page.mouse.move(5, 5);
    await still();
    await page.evaluate(() => WaffleNavHost.selectDocument("sch"));
    assert.deepEqual(await camera(), place);
    await page.evaluate(() => { agentStream = null; return WaffleNavHost.selectDocument("pcb"); });
    await input.fill("Stream it");
    await input.press("Enter");
    await page.waitForFunction(() => globalThis.agentStream);
    await page.evaluate(() => agentCall("render_artifact", {title:"Parts", html:'<button data-probe-ref="C1">C1</button><button data-probe-ref="ZZ9">ZZ9</button>'}));
    await page.evaluate(() => agentStream.end("Two parts.\n\nOne of them is not in the design."));
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).status === "answered");
    assert.deepEqual(await view.locator(".ui-exchange").last().locator(".intel-answer, figure").evaluateAll(all => all.map(e => e.localName === "figure" ? "figure" : e.textContent)), ["Two parts.", "figure", "One of them is not in the design."], "a figure stands behind the first paragraph");
    const drawn = view.frameLocator("iframe").getByRole("button");
    for (const where of [name, drawn.first()]) {
      place = await away();
      await where.click();
      await page.waitForFunction(() => WaffleNavHost.doc().items.find(i => i.id === WaffleNavHost.selection()[0])?.ref === "C1");
      assert.equal(await page.evaluate(() => WaffleNavHost.currentId()), "pcb");
      await page.waitForFunction(cx => WaffleNavHost.view().camera().cx !== cx, place[0]);
      await page.evaluate(() => WaffleNavHost.select([]));
    }
    await drawn.last().click();
    await page.getByText("ZZ9 is not in this project.").first().waitFor();
    assert.deepEqual(s.errors, []);
    await s.close();

    // The first save opens the project again from its folder. The conversation goes on, and what waits in it can still be applied. It is there when the folder is opened again.
    const first = await host.session(), kept = first.page.locator('[data-tool-surface="agent"]'), saved = path.join(dir, "Saved", "Demo.waffle");
    const {document_id, id} = await first.page.evaluate(async () => { const h = WaffleNavHost; await h.openProject(WaffleParts.example()); const board = h.project().documents.find(d => d.kind === "pcb"); await h.selectDocument(board.id); return {document_id:board.id, id:board.items.find(i => i.ref === "C1").id}; });
    await first.page.evaluate(agentHost, {edits:[{document_id, id, part:true, field:"value", value:"270 pF"}]});
    await first.page.evaluate(async () => { await WaffleLazy.need("WaffleAskUI"); await WaffleAskUI.open(); await WaffleAskUI.refresh(); });
    await kept.locator("textarea").fill("Change it.");
    await kept.locator("textarea").press("Enter");
    await kept.locator(".agent-change").waitFor();
    host.create(() => saved);
    await first.page.evaluate(() => { void WaffleNavHost.act("save"); });
    await first.page.waitForFunction(() => { const f = WaffleNavHost.folderProject(); return f && !f.dirty; });
    await kept.locator(".agent-change").waitFor();
    assert.deepEqual(await first.page.evaluate(() => WaffleAskUI.turns.map(t => [t.prompt, t.proposal])), [["Change it.", "pending"]]);
    await kept.locator(".agent-apply").click();
    await waitUntil(first.page, () => WaffleAskUI.turns.at(-1).proposal === "applied");
    host.pick(saved);
    const later = await host.session({context:first.page.context()});
    await open(later);
    await later.page.evaluate(async () => { WafflePrefs.set("butter.ai", true); await WaffleLazy.need("WaffleAskUI"); await WaffleAskUI.open(); });
    await later.page.locator(".ui-exchange", {hasText:"Change it."}).waitFor();
    assert.deepEqual([...first.errors, ...later.errors], []);
    await later.close();
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
}

// One project in several windows. What is typed in one outlives a question that another sends, and a thread that has questions of another window asks before it goes.
async function windowsWalk(browser, profile) {
  const context = await browser.newContext({viewport:profile.viewport, hasTouch:profile.touch, reducedMotion:"reduce", deviceScaleFactor:1}), failed = [];
  let project;
  const open = async () => {
    const {page, errors} = await H.openDemo(context, profile, []), view = page.locator('[data-tool-surface="agent"]');
    failed.push(errors);
    project = await page.evaluate(id => WaffleNavHost.project().id = id ?? WaffleNavHost.project().id, project); // each demo is a project of its own
    await page.evaluate(agentHost, {});
    await page.evaluate(async () => { await WaffleLazy.need("WaffleAskUI"); await WaffleAskUI.open(); await WaffleAskUI.refresh(); });
    return {page, view, input:view.locator("textarea")};
  };
  try {
    const a = await open(), stored = (page, want) => waitUntil(page, async want => { const {draftText, turns} = (await WaffleAgentStore.listThreads(WaffleAgentStore.scopeKey(WaffleNavHost)))[0] ?? {}; return JSON.stringify([draftText, turns?.map(t => t.prompt)]) === want; }, JSON.stringify(want));
    await a.input.fill("x"); await stored(a.page, ["x", []]);
    await a.input.fill(""); await stored(a.page, ["", []]);
    const b = await open();
    await a.input.fill("Unsent plan of A"); await stored(a.page, ["Unsent plan of A", []]);
    await b.input.fill("Question of B"); await stored(b.page, ["Question of B", []]);
    await a.input.evaluate(field => new Promise(done => { // A stores its text again
      const {put} = IDBObjectStore.prototype;
      IDBObjectStore.prototype.put = function (row) { IDBObjectStore.prototype.put = put; this.transaction.addEventListener("complete", () => done()); return put.call(this, row); };
      field.dispatchEvent(new Event("input", {bubbles:true}));
    }));
    await b.input.press("Enter");
    await stored(b.page, ["Unsent plan of A", ["Question of B"]]);
    const c = await open();
    assert.deepEqual([await c.input.inputValue(), await c.page.evaluate(() => WaffleAskUI.turns.map(t => t.prompt))], ["Unsent plan of A", ["Question of B"]]);
    assert.equal(await a.page.evaluate(async id => { await WaffleAskUI.newThread(); await WaffleAskUI.selectThread(id); return WaffleAskUI.turns.length; }, await a.view.locator("[data-thread-id]").first().getAttribute("data-thread-id")), 0);
    await a.view.getByRole("button", {name:"More", exact:true}).click();
    await a.page.getByRole("menuitem", {name:"Delete thread…"}).click();
    const asks = a.page.getByRole("dialog", {name:"Delete this thread?", exact:true});
    await asks.getByText("removes its 1 saved turn from").waitFor();
    await asks.getByRole("button", {name:"Cancel"}).click();
    await stored(a.page, ["Unsent plan of A", ["Question of B"]]);
    await a.input.press("Enter");
    await stored(c.page, ["", ["Question of B", "Unsent plan of A"]]);
    assert.deepEqual(failed.flat(), []);
  } finally { await context.close(); }
}

H.runWalk(async (...args) => { await walk(...args); await agentWalk(...args); await stepsWalk(...args); await folderWalk(args[0]); await windowsWalk(...args); }, "SKIP Ask AI panel walk: Playwright Core unavailable.", "PASS Ask AI panel: off, no provider, approval, opt-out, access and keychain, working, stopped, answered with cross-probing citations, reviewed suggestion with one Undo, out of date, failed, activity and retention; a local agent's changes chosen in part and reviewed as chosen, a saved folder project, names that lead to their objects, a suggestion in steps with locks, a refusal and a large one, questions that wait, a stopped answer kept, the panel closed and open again, Write mode and a deleted thread, problems by sentence, a streamed answer, the record of the thread, an expired login, a question over the limit, pours by outline, focus after Apply and Undo, Stop at once, the cost of marking a net at rest and in a drag, and tags off the writing.");
