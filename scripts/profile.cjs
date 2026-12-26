#!/usr/bin/env node
"use strict";
// What one action in the editor makes happen, what held the page and, when asked, what the workers did.
//   node scripts/profile.cjs BOARD ACTION... [--over MS] [--keep DIR] [--app DIR]        (--help says more)
// In a browser test (docs/ci.md has a whole one), on any page with the editor:
//   const p = await profiler(page), run = await p.run("move a part", fn, arg);     fn runs in the page
//   await p.play("drag", () => page.mouse.move(9, 9))   the same for an action that Playwright performs
//   run.text            the trace as a tree, the blocks and, from profiler(page, {workers: true}), the workers: the message of an assertion
//   run.count("drc request")   how many spans of that owner, type and (when given) name; run.spans has them all
//   run.blocks(100)     page tasks with more than 100 ms of processor time in the app's own code, so a busy machine
//                       does not fail a test; each has the spans that filled it and its heaviest call path
//   run.open            what had not ended when the time was up; run.value is what fn returned (an error is thrown on)
const {createReadStream, createWriteStream} = require("node:fs"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {pipeline} = require("node:stream/promises"), {createGunzip, createGzip} = require("node:zlib");
const {startTrace, readTrace, isTask} = require("./ci/interaction_trace.cjs");
const HELP = `Usage: node scripts/profile.cjs BOARD ACTION... [options]
BOARD    sample, dense (25,000 objects, live pours) or the path of a .waffle project, whose folder is copied first
ACTION   open, move, delete, undo, drc, repour, release, save, or the id of any editor command, run in this order
  --over MS    list page tasks with more than MS of processor time in our code (20)
  --keep DIR   keep each action's Chrome trace with our spans added, for DevTools > Performance or Perfetto.
               Chrome writes the addresses of loaded files into it, and with them folder names: look before you share it.
  --workers    also say what each worker did, and keep call paths in the Chrome trace. This makes the workers slower, so
               times of worker requests, and of checks that wait for them, are not the user's: take those without it.
  --app DIR    profile the app folder of another build
In the tree a line is "what (whose) xN, how it ended, time, held, steps, longest, counts":
  xN           N of the same kind that ended the same way, on one line
  time         from asking to the end, waiting included (the longest of the N)
  held         page time of its own steps (the sum of the N); it is missing where nobody measured any
  steps        how many turns that work took, when more than one each (the sum); longest: the longest single step
  lost, sent   and other counts are sums
Needs Chrome or Chromium (CHROME=path) and playwright-core (NODE_PATH=scripts/ci/node_modules).`;
const BUILT = ["sample", "dense"], QUIET = 400, MOST = 60000, TASKS = ["devtools.timeline", "blink.user_timing", "toplevel"], SHOWN = 8, wanted = e => isTask(e) && e.dur >= 1000 || ["Profile", "ProfileChunk", "waffle.at"].includes(e.name);

// ---- Chrome's trace -----------------------------------------------------------------------------
// The processor samples of each thread: {pid, tid, nodes, samples: [[ts, µs, node id]]}.
function threads(events) {
  const streams = new Map();
  for (const e of events.filter(e => e.name.startsWith("Profile")).sort((a, b) => a.ts - b.ts)) {
    const key = e.pid + "/" + e.id, data = e.args.data;
    if (e.name === "Profile") { streams.set(key, {pid: e.pid, tid: e.tid, at: data.startTime, nodes: new Map(), samples: []}); continue; }
    const thread = streams.get(key);
    if (!thread) continue;
    for (const node of data.cpuProfile?.nodes || []) thread.nodes.set(node.id, node);
    (data.cpuProfile?.samples || []).forEach((id, i) => { thread.at += data.timeDeltas[i]; thread.samples.push([thread.at, data.timeDeltas[i], id]); });
  }
  return [...streams.values()];
}
// The same from the page's own profiler.
function ofPage({nodes, samples, timeDeltas, startTime: at}, {pid, tid}) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  for (const node of nodes) for (const id of node.children || []) byId.get(id).parent = node.id;
  return {pid, tid, nodes: byId, samples: samples.map((id, i) => [at += timeDeltas[i], timeDeltas[i], id])};
}
// The app's own code: its files and the workers it starts from memory, without the recorder.
const ours = ({url}) => /^blob:|\/\/127\.0\.0\.1|\/app\//.test(url) && !/\/(trace|performance-diagnostics)\.js$/.test(url);
const site = f => (f.functionName || "(anonymous)") + " " + (f.url.startsWith("blob:") ? "blob" : f.url.split("/").pop()) + ":" + (f.lineNumber + 1);
// The processor time of the app's code between two moments, and the call path that goes on while one call has at
// least half of the time of its caller.
function heaviest({nodes, samples}, from, to) {
  const spent = new Map(), callees = new Map([["", new Set()]]);
  let own = 0;
  for (const [at, us, id] of samples) {
    if (at < from || at > to) continue;
    const calls = [];
    for (let node = nodes.get(id); node; node = nodes.get(node.parent)) if (ours(node.callFrame)) calls.unshift(site(node.callFrame));
    if (!calls.length) continue;
    own += us;
    let caller = "";
    for (const call of new Set(calls)) {
      spent.set(call, (spent.get(call) || 0) + us);
      callees.get(caller).add(call); caller = call;
      if (!callees.has(call)) callees.set(call, new Set());
    }
  }
  const calls = [];
  for (let call = "", least = own / 2; calls.length < 40; calls.push(call), least = spent.get(call) / 2) {
    call = [...callees.get(call)].filter(c => !calls.includes(c)).sort((a, b) => spent.get(b) - spent.get(a))[0];
    if (!call || spent.get(call) < least) break;
  }
  return {own: own / 1000, path: calls.length > 5 ? [calls[0], "...", ...calls.slice(-4)] : calls};
}
// The page tasks since the action began, each with the spans whose steps filled it.
function tasks(events, mark, samples, spans) {
  const steps = spans.flatMap(span => span.steps ? span.long.map(([at, ms]) => ({span, at, to: at + ms}))
    : span.ended && span.started ? [{span, at: span.started, to: span.ended, whole: true}] : []);
  return events.filter(e => isTask(e) && e.pid === mark.pid && e.tid === mark.tid && e.ts >= mark.ts).map(e => {
    const at = mark.at + (e.ts - mark.ts) / 1000, to = at + e.dur / 1000, {own, path} = heaviest(samples, e.ts, e.ts + e.dur);
    // A span without steps may be waiting: it fills the task only when it lies within it.
    const inside = steps.filter(s => !s.whole || s.at >= at - 1 && s.to <= to + 1).map(s => ({span: s.span, ms: Math.min(to, s.to) - Math.max(at, s.at)})).filter(s => s.ms > 1);
    for (const s of inside) s.self = s.ms - inside.filter(x => x.span.parent === s.span.id).reduce((sum, x) => sum + x.ms, 0);
    return {at: at - mark.at, ms: e.dur / 1000, cpu: (e.tdur ?? e.dur) / 1000, own, path,
      spans: inside.filter(s => s.self > (to - at) / 10).sort((a, b) => b.self - a.self).map(s => label(s.span) + " " + Math.round(s.self))};
  });
}
// Our spans in Chrome's file, as timings of the page: on its clock, before its own events.
async function addSpans(file, mark, spans) {
  const ts = ms => Math.round(mark.ts + (ms - mark.at) * 1000), out = file + ".part", rows = [];
  for (const s of spans) if (s.ended) {
    const row = {cat: "blink.user_timing", name: label(s), id2: {local: "0x" + s.id.toString(16)}, pid: mark.pid, tid: mark.tid};
    rows.push({...row, ph: "b", ts: ts(s.at), args: {outcome: s.outcome}}, {...row, ph: "e", ts: ts(s.ended), args: {}});
  }
  await pipeline(createReadStream(file), createGunzip(), async function* (source) {
    let begun = false;
    for await (const chunk of source) {
      const cut = begun ? 0 : chunk.indexOf("[") + 1;
      if (cut) { begun = true; yield chunk.subarray(0, cut); yield Buffer.from("\n" + rows.map(row => JSON.stringify(row) + ",").join("\n")); }
      yield chunk.subarray(cut);
    }
  }, createGzip(), createWriteStream(out));
  fs.renameSync(out, file);
}

// ---- One action ---------------------------------------------------------------------------------
const label = s => [s.owner, s.type, s.name].filter(Boolean).join(" ");
const some = (list, what, line) => [...list.slice(0, SHOWN).map(line), ...(list.length > SHOWN ? [`and ${list.length - SHOWN} more ${what}`] : [])];
async function profiler(page, {keep, workers: all, quiet = QUIET, most = MOST} = {}) {
  await page.evaluate(() => {
    // Most workers start from memory. Such a worker is known by the file that asked for it.
    const from = globalThis.__profileWorkers = {}, make = URL.createObjectURL;
    URL.createObjectURL = blob => {
      const url = make.call(URL, blob);
      from[url] = Error().stack.match(/[\w.-]+\.js(?=:\d)/g)?.find(file => !/^(worker-pool|live-pour-client)\.js$/.test(file));
      return url;
    };
    return WaffleLazy.need("WafflePerformanceDiagnostics").then(() => {});
  });
  const cdp = await page.context().newCDPSession(page), kept = new Map();
  const run = (name, fn, arg) => play(name, () => page.evaluate(fn, arg));
  async function play(name, act) {
    // Chrome's trace samples the page and every worker or nothing, and a worker that is sampled answers its next requests
    // much later. So the page is sampled by its own profiler, and the workers only when asked.
    const stop = await startTrace(cdp, all ? undefined : TASKS);
    if (!all) { await cdp.send("Profiler.enable"); await cdp.send("Profiler.start"); }
    const sampled = async () => all ? null : (await cdp.send("Profiler.stop")).profile;
    await page.evaluate(() => {
      globalThis.__profile = {lease: WaffleDiagnostics.startPerformance(), at: performance.now()};
      performance.mark("waffle.at", {startTime: __profile.at});
    });
    let timer;
    const late = new Promise(done => { timer = setTimeout(done, most, {late: true}); });
    // Chrome fails a promise that nothing can settle any more, once it is collected: that action does not end either.
    const failed = error => /promise was garbage collected/i.test(error?.message) ? late : {error};
    const done = await Promise.race([Promise.resolve().then(act).then(value => ({value}), failed), late]);
    clearTimeout(timer);
    if (done.error) {
      const ended = Promise.allSettled([page.evaluate(() => __profile.lease.stop()), sampled(), stop(null, () => false)]);
      await Promise.race([ended, new Promise(done => setTimeout(done, 5000).unref())]); // a page that crashed does not answer
      throw done.error;
    }
    // Over when no span is open and no check waits for its delay, and it has stayed so.
    const got = await page.evaluate(async ({quiet, most}) => {
      const seen = () => WaffleTrace.rows().reduce((sum, {counts}) => Object.values(counts).reduce((n, c) => n + c, sum), 0);
      const waiting = () => globalThis.WaffleChecks?.scheduler.stats().armed || [], begun = performance.now();
      let still = begun, last = seen();
      for (let now = begun; now - still < quiet && now - begun < most; now = performance.now()) {
        await new Promise(done => setTimeout(done, 50));
        const count = seen();
        if (count !== last || WaffleTrace.openSpans().length || waiting().length) { last = count; still = performance.now(); }
      }
      __profile.lease.stop();
      return {at: __profile.at, spans: WaffleTrace.spans(), waiting: waiting(), tree: WaffleTrace.tree(), from: __profileWorkers};
    }, {quiet, most: done.late ? 0 : most});
    const word = name.replace(/\W+/g, "-"), nth = (kept.get(word) || 0) + 1, file = keep && path.join(keep, word + (nth > 1 ? "-" + nth : "") + ".trace.json.gz");
    kept.set(word, nth);
    if (file) { fs.mkdirSync(keep, {recursive: true}); fs.rmSync(file, {force: true}); }
    const own = await sampled(), events = await stop(file, wanted) || await readTrace(file, wanted), at = events.find(e => e.name === "waffle.at");
    if (!at) throw Error("Chrome's trace has no mark of the action's start.");
    const mark = {pid: at.pid, tid: at.tid, ts: at.ts, at: got.at}, streams = own ? [ofPage(own, at)] : threads(events), isPage = t => t.pid === mark.pid && t.tid === mark.tid;
    if (file) await addSpans(file, mark, got.spans);
    const from = t => [...t.nodes.values()].map(n => got.from[n.callFrame.url]).find(Boolean) || "";
    const blocks = tasks(events, mark, streams.find(isPage) || {nodes: new Map(), samples: []}, got.spans).sort((a, b) => b.cpu - a.cpu);
    const workers = streams.filter(t => t.pid === mark.pid && !isPage(t)).map(t => ({...heaviest(t, mark.ts, Infinity), from: from(t)})).filter(w => w.own >= 1).sort((a, b) => b.own - a.own);
    const over = ms => blocks.filter(b => Math.min(b.cpu, b.own) > ms), open = [...(done.late ? ["the action itself"] : []), ...got.spans.filter(s => !s.ended).map(label), ...got.waiting.map(id => id + " waits for its delay")];
    const text = (ms = 20) => [name, got.tree || "(nothing recorded)",
      ...some(over(ms), "blocks", b => `block at ${Math.round(b.at)}: ${Math.round(b.ms)} ms, processor ${Math.round(b.cpu)}, our code ${Math.round(b.own)}; ${b.spans.join(", ") || "not attributed"}; ${b.path.join(" > ")}`),
      ...some(workers, "workers", w => `worker${w.from && " of " + w.from}: ${Math.round(w.own)} ms; ${w.path.join(" > ")}`),
      ...(open.length ? [`not over after ${most / 1000} s, still open: ${open.join(", ")}`] : [])].join("\n");
    return {value: done.value, spans: got.spans, open, workers, blocks: over, text: text(), say: text, file,
      count: what => got.spans.filter(s => (label(s) + " ").startsWith(what + " ")).length};
  }
  return {run, play};
}

// ---- The command line ---------------------------------------------------------------------------
// Each runs in the page. Later ones use what the board and the ones before them left.
const ACTIONS = {
  move: () => {
    const H = WaffleNavHost, parts = H.doc().items.filter(i => i.kind === "part" && !i.locked), part = parts[parts.length >> 1];
    H.edit(() => { part.x += .5; }, "Move", [part]);
  },
  delete: () => {
    const H = WaffleNavHost, tracks = H.doc().items.filter(i => (i.kind === "track" || i.kind === "wire") && !i.locked);
    H.select([tracks[tracks.length >> 1].id]); H.act("delete");
  },
  release: async () => {
    const H = WaffleNavHost, [R, U] = await Promise.all([WaffleLazy.need("WaffleRevisions"), WaffleLazy.need("WaffleRevisionsUI")]);
    const button = async name => {
      for (;;) {
        const found = [...document.querySelectorAll("dialog.revisions-dialog button")].find(b => name.test(b.textContent));
        if (found && !found.disabled) return found;
        await new Promise(done => setTimeout(done, 20));
      }
    };
    const now = R.working(H.project());
    if (!now || now.legacy || !R.isDraft(now)) H.edit(() => now && !now.legacy ? R.newFrom(H.project()) : R.start(H.project()), "Start revision", [{fields: ["revision", "revisions", "releases"]}]);
    await U.open({}, {view: "release"});
    const release = await button(/^Release Rev/);
    for (const i of document.querySelectorAll("dialog.revisions-dialog table[aria-label=Checks] input")) { i.value = "Profiling"; i.dispatchEvent(new Event("input", {bubbles: true})); }
    release.click(); await button(/^Back$/);
    document.querySelector("dialog.revisions-dialog").close();
  }
};
async function openProject(folder) {
  const H = WaffleNavHost;
  if (folder) {
    H.act("open");
    for (let f; !(f = H.folderProject?.()) || !f.hasPresented(f.activeId);) await new Promise(done => setTimeout(done, 10));
  } else if (globalThis.makeWaffleBenchmarkBoard) {
    const {d, defs} = makeWaffleBenchmarkBoard(), project = Waffle.project("Dense");
    project.documents = [d]; project.library = [...defs.values()];
    d.items.forEach((item, k) => { if (item.kind === "part") item.pinNets = {1: "N" + k % 64, 2: "N" + (k + 1) % 64}; else if (item.kind !== "track") item.net = "N" + k % 64; });
    await WaffleLazy.need("WaffleRules");
    const box = (a, b, c, e) => [[a, b], [c, b], [c, e], [a, e]];
    [["Top", "GND", box(1, 1, 180, 270)], ["Top", "VCC", box(180, 1, 367, 270)], ["Bottom", "GND", box(1, 1, 367, 140)], ["Bottom", "VCC", box(1, 140, 367, 270)]]
      .forEach(([layer, net, outline], pourIndex) => d.items.push(WafflePolygonPour.make(outline, {layer, net, pourIndex, removeDeadCopper: false})));
    await H.replaceProject(project, {force: true});
    H.edit(() => WafflePolygonPour.apply(H.doc(), H.defs(), {project: H.project()}));
  } else await H.replaceProject(WaffleParts.example(), {force: true});
  const board = (folder ? H.folderProject().documents() : H.project().documents).find(d => d.kind === "pcb");
  if (board) H.selectDocument(board.id);
  while (board && !(H.doc()?.id === board.id && H.doc().items)) await new Promise(done => setTimeout(done, 10));
}
// An editor in Chrome, before a project is open: {page, errors, open, close}. Its save and open dialogs answer with a copy.
async function editor(board, {app} = {}) {
  if (!BUILT.includes(board) && !(/\.waffle$/.test(board) && fs.statSync(board, {throwIfNoEntry: false})?.isFile())) throw Error(`No board "${board}": sample, dense or the path of a .waffle file.`);
  const {chromium} = require("playwright-core"), serveApp = require("../tests/support/browser-app-server.cjs");
  const {folderHost} = require("../tests/support/browser-folder-host.cjs"), root = path.join(__dirname, "..");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-profile-")), copy = path.join(scratch, "project");
  let server, browser;
  const close = async () => { await browser?.close(); await server?.close(); fs.rmSync(scratch, {recursive: true, force: true}); };
  try {
    server = await serveApp({root: path.resolve(app || path.join(root, "app")), decode: true, requireFile: true, plain: true});
    browser = await chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"});
    const host = folderHost(browser, {url: server.url});
    if (BUILT.includes(board)) host.create(() => path.join(copy, "Profile.waffle"));
    else {
      fs.cpSync(path.dirname(path.resolve(board)), copy, {recursive: true, filter: file => !path.basename(file).startsWith(".")});
      host.pick(path.join(copy, path.basename(board)));
    }
    const {page, errors} = await host.session();
    page.setDefaultTimeout(0);
    if (board === "dense") await page.addScriptTag({path: path.join(root, "tests/pcb/dense-board.js")});
    await page.evaluate(() => WafflePower.setMode("off")); // as on mains power: no work is put off to save energy
    return {page, errors, close, open: () => page.evaluate(openProject, !BUILT.includes(board))};
  } catch (error) { await close(); throw error; }
}
async function main(args) {
  const {values, positionals: [board, ...actions]} = require("node:util").parseArgs({args, allowPositionals: true, options: {
    help: {type: "boolean", short: "h"}, over: {type: "string", default: "20"}, keep: {type: "string"}, app: {type: "string"}, workers: {type: "boolean"}}});
  if (values.help || !actions.length) { console.log(HELP); return values.help ? 0 : 2; }
  const {page, errors, open, close} = await editor(board, values);
  try {
    const wrong = await page.evaluate(ids => ids.filter(id => !WaffleKeymap.command(id) && !WaffleLazy.diagnosticAction(id)), actions.filter(a => a !== "open" && !ACTIONS[a]));
    if (wrong.length) throw Error(`No action "${wrong.join('", "')}": open, ${Object.keys(ACTIONS).join(", ")}, undo, drc, repour, save, or the id of an editor command.`);
    const p = await profiler(page, values), opened = await p.play("open", open);
    for (const action of actions) {
      const run = action === "open" ? opened : await p.run(action, ACTIONS[action] || (id => WaffleNavHost.act(id)), action);
      console.log("# " + run.say(+values.over) + (run !== opened && opened.open.length ? "\nopening was not over before this: some of it can be here" : "") + (run.file ? "\nkept in " + run.file : "") + "\n");
    }
    if (errors.length) { console.error("Errors in the page:\n" + errors.join("\n")); return 1; }
    return 0;
  } finally { await close(); }
}
module.exports = {profiler, editor};
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(/^No (board|action) /.test(error.message) ? error.message : error); process.exitCode = 1; });
