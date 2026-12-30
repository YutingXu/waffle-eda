"use strict";
// Ask AI panel walk: flag off, no provider, approval required, opted out, access settings, keychain
// states, working and stopped, answered with citations that cross-probe, suggested change reviewed and
// applied as one Undo step, out of date, failed, activity and its retention, and the "/" palette entry.
// Then a local agent (a stub of the desktop host, no real program): some of its changes chosen, applied and undone from
// the keyboard's place, a question stopped at once, an answer that streams in, what the next question tells of the thread,
// a login that ran out and a question over the limit, what marking a large net costs, at rest and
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

// WaffleHost's agent calls: a question that starts with Change drafts `edits` over MCP, and Hold never ends. Stream writes
// two blocks in pieces as `agentStream` lets it, and Login ends as Claude Code does when its login ran out.
function agentHost(edits) {
  const listeners = new Set(), replies = new Map(), emit = event => { for (const fn of listeners) fn(event); };
  const say = (turnId, ...rows) => emit({type:"stdout", turnId, text:rows.map(row => JSON.stringify(row) + "\n").join("")});
  const piece = text => ({type:"stream_event", event:{type:"content_block_delta", delta:{type:"text_delta", text}}}), block = text => ({type:"assistant", message:{content:[{type:"text", text}]}});
  const play = async (turnId, input) => {
    const asked = input.split("\nThe user's question:\n").at(-1);
    await new Promise(r => setTimeout(r, 0));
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
    for (const [n, args] of (asked.startsWith("Change") ? edits : []).entries()) await new Promise(done => {
      replies.set("r" + n, done);
      emit({type:"mcp_request", turnId, requestId:"r" + n, message:{jsonrpc:"2.0", id:n, method:"tools/call", params:{name:"propose_edit", arguments:args}}});
    });
    emit({type:"stdout", turnId, text:JSON.stringify({type:"assistant", message:{content:[{type:"text", text:"Done."}]}}) + "\n"});
    emit({type:"exit", turnId, code:0, signal:null});
  };
  const tool = {path:"/bin/claude", resolvedPath:"/bin/claude", sha256:"0".repeat(64)};
  globalThis.WaffleHost = Object.assign(globalThis.WaffleHost ?? {}, {agentAvailable:true, agentList:async () => ({platform:"macos", tools:{"claude-code":tool}}),
    agentProbe:async () => [], agentChoose:async () => null, agentForget:async () => true, agentSend:async () => true, agentCancel:() => true,
    agentStart:async spec => { globalThis.agentSpec = spec; void play(spec.turnId, spec.stdinText); return {scratchDir:"/tmp/agent", mcpCommand:"/bin/waffle", mcpArgs:[]}; },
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
    assert.match(await view.locator(".ui-exchange").last().textContent(), /Shared with Claude Code: Sensor board and this thread, Review mode/);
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

    // The next question tells the thread as it is now: what was applied, and what Edit › Undo took back.
    const ask = async text => { await input.fill(text); await input.press("Enter"); await page.waitForFunction(q => WaffleAskUI.turns.at(-1).prompt === q && WaffleAskUI.turns.at(-1).status !== "working", text); return page.evaluate(() => agentSpec); };
    const told = spec => spec.stdinText.split("\n").filter(l => l.startsWith('{"question"')).map(l => JSON.parse(l));
    await ask("Change them again.");
    await change.last().getByRole("button", {name:"Apply 5 changes"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    let rows = told(await ask("What did you do?"));
    assert.equal(rows.length, await page.evaluate(() => WaffleAskUI.turns.length - 1), "every earlier question is in it");
    assert.deepEqual([rows[0].suggested.state, rows[0].suggested.changes.length, rows[0].suggested.left_out.length], ["applied, then undone", 3, 2]);
    assert.deepEqual([rows.at(-1).question, rows.at(-1).suggested.state, rows[1].no_answer], ["Change them again.", "applied", "stopped by the user"]);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    const spec = await ask("And now?");
    rows = told(spec);
    assert.equal(rows.at(-2).suggested.state, "applied, then undone");
    assert.match(await words(change.last()), /Undone\./, "the page says the same");
    assert.ok(spec.args.includes("--system-prompt") && !spec.args.some(a => a.includes("And now?")) && spec.stdinText.endsWith("\nAnd now?"));
    assert.match(spec.stdinText, /"open_document":\{"name":"Sensor board"/);

    // A login that ran out is the sign-in state, with the command that renews it.
    await ask("Login?");
    const out = view.locator(".ui-exchange").last();
    assert.match(await words(out), /Claude Code is signed out\./);
    assert.equal(await page.evaluate(() => WaffleAskUI.turns.at(-1).loginCmd), "claude auth login");
    await out.getByRole("button", {name:"Copy sign-in command"}).waitFor();

    // A question over the limit stays whole in the field, with words for it, and does not go out.
    const count = await page.evaluate(() => WaffleAskUI.turns.length);
    await input.fill("x".repeat(8012));
    assert.match(await view.locator(".ui-composer-status").textContent(), /12 characters too long/);
    assert.equal(await view.getByRole("button", {name:"Ask", exact:true}).isDisabled(), true);
    await input.press("Enter");
    assert.deepEqual([await page.evaluate(() => WaffleAskUI.turns.length), (await input.inputValue()).length], [count, 8012]);
    await input.fill("");

    // A new thread starts with nothing of the old one, and the old one comes back whole.
    await page.evaluate(() => WaffleAskUI.newThread());
    assert.deepEqual(told(await ask("Fresh start.")), []);
    await page.evaluate(() => { const old = [...document.querySelectorAll("[data-thread-id]")].at(-1); return WaffleAskUI.selectThread(old.dataset.threadId); });
    assert.equal(told(await ask("Back again.")).length, count);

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

// A suggestion in steps, as an agent's draft hands it over (agent-steps.js): the ticks, the preview on the canvas, an edit of the user
// beside it and one against it, and what is applied is one step of Undo. The steps are written by hand here.
async function stepsWalk(browser, profile, shots) {
  const shot = (page, name) => H.shot(page, shots && path.join(shots, profile.name), name, "body");
  const {page, errors} = await H.openDemo(browser, profile, []);
  try {
    await page.evaluate(agentHost, []);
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
    const view = page.locator('[data-tool-surface="agent"]'), change = view.locator(".agent-change"), bar = page.locator(".agent-preview-bar"), row = name => change.locator(".agent-change-row", {hasText:name}).first();
    const words = async at => (await at.textContent()).replaceAll("\u00a0", " "), ends = () => change.locator(".agent-change-row > :last-child").allTextContents(), ticks = () => change.locator(".agent-change-row input").evaluateAll(all => all.map(i => Number(i.checked)).join(""));
    const edit = change => page.evaluate(([key, value]) => { const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb"), item = board.items.find(i => i.kind === "track" && i.net === key);
      h.edit(() => { item.width = value; }, "Set width"); }, change);
    await change.waitFor();
    assert.equal(await words(change.locator(".ui-section-title")), "Move C1, Route FILTER, 2 more changes");
    assert.deepEqual([await ticks(), (await ends()).slice(0, 2)], ["1111", ["Moved", "Changed"]]);
    assert.equal(await row("Route FILTER").locator(".ui-row-detail").textContent(), "2 tracks, 1 via, 5.1 mm long, 1 removed");
    await shot(page, "14-steps");
    // Taking a step away takes what was built on it, on the card and on the canvas.
    await row("Move C1").locator("input").uncheck();
    assert.deepEqual([await ticks(), (await ends()).slice(0, 2)], ["0011", ["Left out", "Needs Move C1"]]);
    assert.match(await words(bar), /Preview of 2 of 4 changes\. Widen VDD, Set R2/);
    assert.equal(await page.evaluate(() => { const {proposal, enabledOpIds} = WaffleAgentOverlay.state().preview; return proposal.steps.map(s => Number(s.ops.every(n => enabledOpIds.has(n)))).join(""); }), "0011");
    await shot(page, "15-steps-left-out");
    await row("Route FILTER").locator("input").check();
    assert.equal(await ticks(), "1111");
    await row("Widen VDD").hover();
    assert.ok(await page.evaluate(() => { const {proposal, focused} = WaffleAgentOverlay.state().preview; return String(focused) === String(proposal.steps[2].ops); }), "the row that is pointed at stands out on the canvas");
    // The user goes on working: what is beside the suggestion leaves it be, and what is against a step takes that step only.
    await edit(["VIN", .9]);
    await page.waitForTimeout(250);
    assert.deepEqual([await ticks(), await page.evaluate(() => WaffleAskUI.turns.at(-1).proposal)], ["1111", "pending"]);
    await edit(["VDD", .8]);
    await change.getByText("No longer fits").waitFor();
    assert.deepEqual([await ticks(), await row("Widen VDD").locator("input").isDisabled(), await change.locator(".agent-apply").textContent()], ["1101", true, "Apply 3 changes"]);
    await shot(page, "16-step-out-of-date");
    await change.getByRole("button", {name:"Review…"}).click();
    const review = page.locator("dialog[open]");
    await review.waitFor();
    assert.deepEqual([await review.locator(".ui-section-title").allTextContents(), await review.locator(".is-primary").textContent()],
      [["Move C1", "Route FILTER", "Set R2 to 220 Ω"], "Apply 3 changes"], "the review is of what is chosen");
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
    assert.deepEqual([await ticks(), await row("Move C1").locator("input").isDisabled(), await change.locator(".agent-apply").textContent()], ["0011", true, "Apply 2 changes"]);
    await shot(page, "17-step-locked");
    await lock(["C1"], false);
    await page.waitForFunction(() => document.querySelectorAll(".agent-change-row input:checked").length === 4);
    const stood = await lock(["C1"], true, true);
    await row("Move C1").getByText("C1 is locked").waitFor();
    assert.deepEqual([await places(), await page.evaluate(() => WaffleAskUI.turns.at(-1).proposal)], [stood, "pending"], "a locked part stays where it is");
    await lock(["C1"], false);
    await page.waitForFunction(() => document.querySelectorAll(".agent-change-row input:checked").length === 4);
    // An edit right before Apply is seen, too: nothing is applied that the card did not show.
    const before = await page.evaluate(() => { const h = WaffleNavHost, item = h.project().documents.find(d => d.kind === "pcb").items.find(i => i.net === "VDD" && i.kind === "track");
      h.edit(() => { item.width = .8; }, "Set width"); document.querySelector(".agent-apply").click(); return JSON.stringify(h.project()); });
    await change.getByText("No longer fits").waitFor();
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.project())), before);
    // What is applied is told, with what was left out, and one Undo takes all of it back.
    await change.getByRole("button", {name:"Apply 3 changes"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "applied");
    assert.match(await words(change), /3 changes applied as one step\. Left out: Widen VDD\./);
    assert.equal(await page.evaluate(() => { const d = WaffleNavHost.project().documents, board = d.find(x => x.kind === "pcb"); return board.items.filter(i => /^step-/.test(i.id)).length + d.find(x => x.kind === "schematic").items.find(i => i.ref === "R2").value; }), "3220 Ω");
    await change.locator("summary").click();
    await shot(page, "18-steps-applied");
    await change.getByRole("button", {name:"Undo"}).click();
    await page.waitForFunction(() => WaffleAskUI.turns.at(-1).proposal === "undone");
    assert.deepEqual(await page.evaluate(() => JSON.parse(JSON.stringify(WaffleNavHost.project()))), JSON.parse(before), "one Undo takes it back");

    // Another suggestion. What only the design itself can refuse leaves it as it is, with the reason, until other ticks are tried.
    const suggest = make => page.evaluate(async source => {
      const h = WaffleNavHost, live = h.project(), steps = [];
      let now = Waffle.clone(live);
      new Function("step", source)((title, change) => { const next = Waffle.clone(now); change(next.documents.flatMap(d => d.items), next); steps.push({id:"s" + steps.length, tool:"set_values", title, needs:[], ops:WaffleProposal.diff(now, next)}); now = next; });
      const proposal = WaffleAgentSteps.suggestion({steps}, live, {tool:"agent.claude-code", summary:"Agent"});
      WaffleAskUI.turns.push({prompt:"Again.", kind:"local", provider:"claude-code", providerLabel:"Claude Code", status:"answered", context:"Sensor board", reads:[], artifacts:[],
        result:{status:"answered", text:"Here it is.", citations:[], proposal, proposalRevision:h.revision()}, proposal:"pending", proposalBaseRevision:h.revision()});
      await WaffleAskUI.refresh();
      return proposal.steps.map(s => s.needs);
    }, make);
    const last = view.locator(".agent-change").last(), box = n => last.locator(".agent-change-row input").nth(n);
    assert.deepEqual(await suggest(`for (const [from, to] of [["R1", "R9"], ["R2", "r1"]]) step("Rename " + from, all => { for (const i of all) if (i.ref === from) i.ref = to; });`), [[], [0]], "a name is free once the step that gives it up is in");
    await box(0).uncheck();
    assert.deepEqual([await box(1).isChecked(), await last.getByRole("button", {name:"Review…"}).isDisabled(), await last.locator(".agent-apply").isDisabled()], [false, true, true]);
    await page.evaluate(() => { WaffleAskUI.turns.at(-1).result.proposal.steps[1].needs.length = 0; return WaffleAskUI.refresh(); });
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

    // A large suggestion on a large board: a row that is pointed at or ticked answers at once.
    await page.evaluate(() => { const h = WaffleNavHost, doc = h.project().documents.find(d => d.kind === "pcb"), items = Array.from({length:50000}, (_, i) => ({id:"big-" + i, kind:"track", net:"BIG", layer:"Top", width:.2, points:[[i % 250, 40 + Math.floor(i / 250)], [i % 250 + .8, 40 + Math.floor(i / 250)]]}));
      h.edit(() => { doc.items.push(...items); }, "Add", [{doc, items:items.map(i => i.id), fields:[]}]); });
    await suggest(`for (let n = 0; n < 20; n++) step("Widen " + n, all => { for (const i of all) if (i.id.startsWith("big-") && Number(i.id.slice(4)) % 200 === n * 10) i.width = .3; });`);
    const cost = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".agent-change")].at(-1).querySelectorAll(".agent-change-row"), box = rows[3].querySelector("input");
      const time = run => { const at = performance.now(); run(); return performance.now() - at; };
      return {ops:WaffleAskUI.turns.at(-1).result.proposal.ops.length, enter:time(() => rows[3].dispatchEvent(new PointerEvent("pointerenter"))), leave:time(() => rows[3].dispatchEvent(new PointerEvent("pointerleave"))), tick:time(() => box.click())};
    });
    console.log("  a row of " + cost.ops + " operations on 50,000 tracks: " + ["enter", "leave", "tick"].map(k => k + " " + cost[k].toFixed(1) + " ms").join(", "));
    assert.ok(cost.ops === 5000 && cost.enter < 50 && cost.leave < 50 && cost.tick < 150, JSON.stringify(cost));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

H.runWalk(async (...args) => { await walk(...args); await agentWalk(...args); await stepsWalk(...args); }, "SKIP Ask AI panel walk: Playwright Core unavailable.", "PASS Ask AI panel: off, no provider, approval, opt-out, access and keychain, working, stopped, answered with cross-probing citations, reviewed suggestion with one Undo, out of date, failed, activity and retention; a local agent's changes chosen in part, a suggestion in steps, with locks, a refusal and a large one, focus after Apply and Undo, Stop at once, a streamed answer, the record of the thread, an expired login, a question over the limit, the cost of marking a net at rest and in a drag, and tags off the writing.");
