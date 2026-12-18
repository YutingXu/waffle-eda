"use strict";
// After any sequence of changes made to a project folder outside Waffle, the open window shows what
// a fresh window opening the same folder shows: the same model (documents, items, the definitions
// they reference), the same painted schematic and the same chrome (tests/support/browser-project-digest.cjs).
// The outside changes are an agent's MCP writes through the real server (parts from the library,
// wires, sheets added, renamed and deleted, the project renamed) and edits to the files themselves
// (the manifest's name, a part's value, a library member removed).
// Each run replays fixed seeds; on a difference it prints the shortest sequence it found that still
// differs and the parts of the digest that differ. LIVE_COLD_SOAK=<n> adds n random seeds.
// A reload that fails (a sheet file damaged outside Waffle) must reach the user in the status bar.
// One difference is by design (decision 103): a library member removed outside (file and manifest row)
// stays live, marked missing, so the live window keeps drawing its parts and says so in the status bar,
// with no prompt and no conflict, while a fresh window draws nothing for them and reports them once, by
// part and member. That is checked as a named exception, and any other difference still fails. With the
// row kept and the file gone, Restore saved copy makes a fresh open equal the live window; with the row
// removed, opening the folder again makes the window equal a fresh open.
// Real app controls and workers in Chromium, with native folder grants backed by a temporary directory.
// Run with installed Chrome and Playwright Core, Python 3, and on macOS the Swift toolchain (the MCP
// server's folder transactions).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost, snapshot} = require("../support/browser-folder-host.cjs");
const {digest, differences} = require("../support/browser-project-digest.cjs");

const root = path.resolve(__dirname, "../..");
const SAMPLE = path.join(root, "mcp/examples/sensor-interface");
const SEEDS = process.env.LIVE_COLD_SEEDS ? process.env.LIVE_COLD_SEEDS.split(",").map(Number) : [0, 11]; // LIVE_COLD_SEEDS=0 replays one
const STEPS = 5;
const soak = Number(process.env.LIVE_COLD_SOAK || 0);

// A small deterministic generator (mulberry32), so a seed names a sequence.
function random(seed) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const PARTS = ["starter-led-0603", "starter-c-0603", "starter-d-sod123", "starter-hdr-1x3", "starter-fb-0603"];
const grid = (r, n) => Math.round(r() * n) * 2.54;
const write = {mode: "write"};
// One outside change, chosen by the generator. MCP changes are tool calls; file changes edit the folder.
const KINDS = {
  place: r => {
    const def = PARTS[Math.floor(r() * PARTS.length)];
    return {label: "MCP places " + def, mcp: [{name: "add_library_part", arguments: {def, ...write}},
      {name: "place_part", arguments: {def, x: 50.8 + grid(r, 40), y: 50.8 + grid(r, 30), ...write}}]};
  },
  wire: r => {
    const x = 25.4 + grid(r, 40), y = 25.4 + grid(r, 40);
    return {label: "MCP draws a wire", mcp: [{name: "add_wire", arguments: {points: [[x, y], [x + 10.16, y]], ...write}}]};
  },
  renameProject: (r, n) => ({label: "MCP renames the project", mcp: [{name: "run_command", arguments: {command: "rename_project", args: {name: "Sensor rev " + n}, ...write}}]}),
  addSheet: (r, n) => ({label: "MCP adds a sheet", mcp: [{name: "run_command", arguments: {command: "add_document", args: {kind: "schematic", name: "Sheet " + n}, ...write}}]}),
  renameSheet: (r, n) => ({label: "MCP renames the schematic", mcp: [{name: "run_command", arguments: {command: "rename_document", args: {document_id: "sch", name: "Front end " + n}, ...write}}]}),
  deleteSheet: (r, n) => ({label: "MCP deletes the last added sheet", mcp: [{name: "list_documents", arguments: {}}], deleteLast: true}),
  manifestName: (r, n) => ({label: "the manifest's name is edited", file: "manifest-name", name: "Edited " + n}),
  partValue: (r, n) => ({label: "a part's value is edited in its sheet file", file: "part-value", value: (n + 1) + "k"}),
  removeLibrary: () => ({label: "a library member is removed", file: "remove-library"})
};
const NAMES = Object.keys(KINDS);
// Seed 0 is the tour: every kind of change once, in order. Other seeds pick kinds at random.
function sequence(seed, steps) {
  const r = random(seed);
  return Array.from({length: seed ? steps : NAMES.length}, (_, n) => {
    const kind = seed ? NAMES[Math.floor(r() * NAMES.length)] : NAMES[n];
    return {kind, ...KINDS[kind](random(seed * 31 + n), n)};
  });
}

function mcp(manifest, calls) {
  return JSON.parse(execFileSync("python3", ["-B", path.join(root, "tests/support/mcp_calls.py"), manifest, JSON.stringify(calls)],
    {encoding: "utf8", timeout: 180000}));
}
// Applies one change to the folder; returns what it did, for the report. A library member it removes
// is added to removed.
function apply(op, dir, manifest, removed = []) {
  if (op.mcp) {
    if (op.deleteLast) {
      const [listed] = mcp(manifest, op.mcp);
      const docs = listed.error ? [] : JSON.parse(listed.text).documents || JSON.parse(listed.text);
      const added = (Array.isArray(docs) ? docs : []).filter(d => /^Sheet \d+$/.test(d.name)).pop();
      if (!added) return "no added sheet";
      const [done] = mcp(manifest, [{name: "run_command", arguments: {command: "delete_document", args: {document_id: added.id}, mode: "write"}}]);
      return done.error ? "refused: " + done.text.slice(0, 120) : "deleted " + added.name;
    }
    return mcp(manifest, op.mcp).map(r => (r.error ? "refused: " : "") + r.text.slice(0, 100)).join(" | ");
  }
  const lines = file => fs.readFileSync(path.join(dir, file), "utf8").split("\n");
  if (op.file === "manifest-name") {
    const text = lines(path.basename(manifest));
    text[0] = text[0].replace(/"name":"[^"]*"/, '"name":' + JSON.stringify(op.name));
    fs.writeFileSync(manifest, text.join("\n"));
    return "manifest name " + op.name;
  }
  const manifestLines = lines(path.basename(manifest));
  if (op.file === "part-value") {
    const sheet = JSON.parse(manifestLines.find(l => l.includes('"docKind":"schematic"') && l.includes('"id":"sch"')) || "null");
    if (!sheet) return "no schematic";
    const text = lines(sheet.path), at = text.findIndex(l => l.startsWith('{"kind":"part"') && /"value":"[^"]*"/.test(l));
    if (at < 0) return "no part with a value";
    text[at] = text[at].replace(/"value":"[^"]*"/, '"value":' + JSON.stringify(op.value));
    fs.writeFileSync(path.join(dir, sheet.path), text.join("\n"));
    return "value " + op.value + " on line " + (at + 1) + " of " + sheet.path;
  }
  if (op.file === "remove-library") {
    const at = manifestLines.findIndex(l => l.startsWith('{"kind":"library"'));
    if (at < 0) return "no library member";
    const member = JSON.parse(manifestLines[at]);
    if (!op.keepRow) {
      manifestLines.splice(at, 1);
      fs.writeFileSync(manifest, manifestLines.join("\n"));
    }
    fs.rmSync(path.join(dir, member.path), {force: true});
    removed.push(member.id);
    return "removed " + member.path;
  }
  throw Error("Unknown change " + op.kind);
}

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-live-cold-")));
  const server = createStaticServer({root: path.join(root, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  let runs = 0;
  // Every text the status bar shows from here on, in statusLog.
  const recordStatus = page => page.evaluate(() => {
    const node = document.getElementById("status");
    globalThis.statusLog = [];
    if (node) new MutationObserver(() => statusLog.push(node.textContent)).observe(node, {childList: true, characterData: true, subtree: true});
  });
  async function open(manifest) {
    host.pick(manifest);
    const s = await host.session();
    await recordStatus(s.page);
    await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    return s;
  }
  // Two animation frames after the reload, so the editor has installed and painted what it read.
  const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  async function coldDigest(manifest, live) {
    const cold = await open(manifest);
    try {
      if (live.active && await cold.page.evaluate(id => WaffleNavHost.doc().id !== id && WaffleNavHost.project().documents.some(d => d.id === id), live.active)) {
        const name = await cold.page.evaluate(id => WaffleNavHost.project().documents.find(d => d.id === id).name, live.active);
        await cold.page.locator("#documents [role=treeitem]").filter({hasText: new RegExp("^\\s*" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$")}).first().click();
        await cold.page.waitForFunction(id => WaffleNavHost.doc().id === id && WaffleNavHost.folderProject().hasPresented(id), live.active);
      }
      await settle(cold.page);
      const d = await digest(cold.page, {documents: live.loaded});
      return {digest: d, errors: cold.errors, status: await cold.page.evaluate(() => globalThis.statusLog || [])};
    } finally { await cold.close(); }
  }
  // Decision 103, for the library members removed outside (file and manifest row): the live window marks
  // each missing and keeps its definition, so it still draws the parts that use it, and the status bar
  // says it was removed from the project. It asks nothing and holds no conflict: Restore cannot bring
  // back a member the manifest no longer lists. A fresh window draws nothing for those parts and reports
  // them once, by part and member. Returns the differences that remain once those are set aside, plus
  // any broken expectation.
  async function exception(live, cold, diffs, removed) {
    if (!removed.length) return diffs;
    const marks = await live.page.evaluate(ids => {
      const h = WaffleNavHost, f = h.folderProject(), p = h.project();
      const prompts = [...document.querySelectorAll("dialog")].filter(d => d.matches(":modal")).map(d => d.textContent.trim().slice(0, 80));
      return ids.map(id => { const ref = f.getDocumentRef(id);
        return {id, missing: ref?.missing === true, conflict: f.conflicts?.get(id)?.message || "", prompts,
          told: (globalThis.statusLog || []).filter(t => ref && t.includes("removed from the project outside Waffle") && t.includes(ref.name)).length,
          live: p.library.some(def => def.id === id),
          parts: p.documents.filter(d => Array.isArray(d.items)).flatMap(d => d.items.filter(i => i.def === id).map(i => ({doc: d.id, id: i.id, ref: i.ref || i.id})))}; });
    }, removed);
    const out = [], allowed = new Set();
    for (const m of marks) {
      if (!m.missing || m.conflict) out.push({part: "decision103.live." + m.id, live: "missing " + m.missing + ", conflict " + JSON.stringify(m.conflict), cold: "marked missing, with no conflict"});
      if (m.prompts.length) out.push({part: "decision103.live." + m.id, live: "prompts open: " + JSON.stringify(m.prompts), cold: "no prompt"});
      if (!m.told) out.push({part: "decision103.live." + m.id, live: "no notice in the status bar", cold: "the status bar says it was removed from the project outside Waffle"});
      if (!m.live) out.push({part: "decision103.live." + m.id, live: "definition dropped", cold: "the definition stays live"});
      if (!m.parts.length) continue;
      const refs = m.parts.map(x => x.ref).join(", "), said = cold.status.filter(t => t.includes(refs) && t.includes(m.id));
      if (said.length !== 1) out.push({part: "decision103.cold." + m.id, live: refs, cold: "reported " + said.length + " times: " + JSON.stringify(cold.status.slice(-6))});
      for (const x of m.parts) allowed.add("scene." + x.doc + "." + x.id);
    }
    return [...out, ...diffs.filter(d => !(allowed.has(d.part) && d.live && !d.cold))];
  }
  // Runs a sequence on a fresh copy of the sample; compares with a cold open after every change
  // (or only after the last, when shrinking). Returns the first difference.
  async function run(ops, {each = true} = {}) {
    runs++;
    const dir = path.join(tmp, "run-" + runs), manifest = path.join(dir, "Sensor.waffle");
    fs.cpSync(SAMPLE, dir, {recursive: true});
    fs.renameSync(path.join(dir, "Board.waffle"), manifest);
    const live = await open(manifest), done = [], removed = [];
    try {
      for (const [k, op] of ops.entries()) {
        const before = snapshot(dir);
        done.push(op.label + ": " + apply(op, dir, manifest, removed));
        const paths = host.changed(before, dir);
        if (paths.length) await host.deliver(live, paths);
        if (!each && k < ops.length - 1) continue;
        await settle(live.page);
        const a = await digest(live.page), cold = await coldDigest(manifest, a);
        const diffs = await exception(live, cold, differences(a, cold.digest), removed);
        for (const e of live.errors.splice(0)) diffs.unshift({part: "errors.live", live: e, cold: ""});
        for (const e of cold.errors) diffs.unshift({part: "errors.cold", live: "", cold: e});
        if (diffs.length) return {ops: ops.slice(0, k + 1), done, diffs};
      }
      return null;
    } finally { await live.close(); }
  }
  // Drops changes while the last one still differs in the same digest part (ddmin, one at a time).
  async function shrink(found) {
    const kind = d => d.part.split(".").slice(0, 2).join(".");
    const wanted = new Set(found.diffs.map(kind));
    let best = found;
    for (let i = best.ops.length - 2; i >= 0 && runs < 40; i--) {
      const trial = best.ops.filter((_, k) => k !== i);
      const r = await run(trial, {each: false});
      if (r && r.diffs.some(d => wanted.has(kind(d)))) best = r;
    }
    return best;
  }
  const failures = [];
  try {
    const seeds = [...SEEDS, ...Array.from({length: soak}, () => Math.floor(Math.random() * 1e9))];
    for (const seed of seeds) {
      const ops = sequence(seed, STEPS), found = await run(ops);
      if (!found) { console.log("PASS seed " + seed + ": " + ops.map(o => o.kind).join(", ") + " leave the window equal to a fresh open"); continue; }
      const small = await shrink(found);
      failures.push({seed, small});
      console.error("FAIL seed " + seed + ": after these outside changes the open window differs from a fresh window opening the folder");
      small.done.forEach((d, n) => console.error("  " + (n + 1) + ". " + d));
      for (const d of small.diffs.slice(0, 12)) console.error("  " + d.part + "\n    live: " + d.live + "\n    cold: " + d.cold);
      if (small.diffs.length > 12) console.error("  … " + (small.diffs.length - 12) + " more");
    }
    // Decision 103's two ways out. With the member's file deleted and its manifest row kept, the one
    // prompt offers Restore saved copy, which writes the member back, after which a fresh open equals the
    // live window. With the row removed too, the window asks nothing, even when the watcher repeats, and
    // keeps the member live, marked missing; opening the folder again makes it equal a fresh open.
    for (const choice of ["Restore saved copy", "Open again"]) {
      runs++;
      const dir = path.join(tmp, "run-" + runs), manifest = path.join(dir, "Sensor.waffle"), removed = [];
      fs.cpSync(SAMPLE, dir, {recursive: true});
      fs.renameSync(path.join(dir, "Board.waffle"), manifest);
      let live = await open(manifest);
      try {
        const before = snapshot(dir);
        apply({kind: "removeLibrary", file: "remove-library", keepRow: choice !== "Open again"}, dir, manifest, removed);
        const paths = host.changed(before, dir);
        await host.deliver(live, paths);
        if (choice === "Open again") {
          await host.deliver(live, paths);
          await settle(live.page);
          const kept = await live.page.evaluate(id => { const f = WaffleNavHost.folderProject();
            return {missing: f.getDocumentRef(id)?.missing === true, conflict: f.conflicts.has(id), prompts: [...document.querySelectorAll("dialog")].filter(d => d.matches(":modal")).length}; }, removed[0]);
          assert.deepEqual(kept, {missing: true, conflict: false, prompts: 0}, "a member removed with its row stays live, marked missing, with no conflict and no prompt");
          await live.close();
          live = await open(manifest);
        } else {
          const prompt = live.page.locator("dialog[open]").filter({hasText: "is missing on disk"});
          await prompt.getByRole("button", {name: choice, exact: true}).click();
          const restored = await live.page.waitForFunction(id => { const f = WaffleNavHost.folderProject(); return !f.getDocumentRef(id)?.missing && !f.conflicts.has(id); }, removed[0], {timeout: 15000})
            .then(() => true, () => false);
          if (!restored) {
            const state = await live.page.evaluate(id => { const f = WaffleNavHost.folderProject();
              return {missing: f.getDocumentRef(id)?.missing ?? "unlisted", conflict: f.conflicts.get(id)?.message ?? null, status: (globalThis.statusLog || []).slice(-4)}; }, removed[0]);
            failures.push({seed: choice});
            console.error("FAIL Restore saved copy left " + removed[0] + " missing: " + JSON.stringify(state) + "; on disk: " +
              JSON.stringify({file: fs.readdirSync(path.join(dir, "libraries")), listed: fs.readFileSync(manifest, "utf8").includes('"id":"' + removed[0] + '"')}));
            continue;
          }
        }
        await settle(live.page);
        const a = await digest(live.page), cold = await coldDigest(manifest, a);
        const diffs = differences(a, cold.digest);
        for (const e of [...live.errors, ...cold.errors]) diffs.unshift({part: "errors", live: e, cold: ""});
        const what = choice === "Open again" ? "after a member is removed with its row and the folder is opened again, the window" : "after Restore saved copy, a fresh open";
        if (!diffs.length) console.log("PASS " + what + " equals " + (choice === "Open again" ? "a fresh open" : "the live window"));
        else {
          failures.push({seed: choice});
          console.error("FAIL " + what + " differs:");
          for (const d of diffs.slice(0, 12)) console.error("  " + d.part + "\n    live: " + d.live + "\n    cold: " + d.cold);
        }
      } finally { await live.close(); }
    }
    // A reload that fails reaches the user: a sheet file damaged outside Waffle is reported in the
    // status bar, as a fresh window reports it, rather than dropped.
    {
      runs++;
      const dir = path.join(tmp, "run-" + runs), manifest = path.join(dir, "Sensor.waffle");
      fs.cpSync(SAMPLE, dir, {recursive: true});
      fs.renameSync(path.join(dir, "Board.waffle"), manifest);
      const live = await open(manifest);
      try {
        const before = await live.page.evaluate(() => document.getElementById("status")?.textContent || "");
        const sheet = path.join(dir, "Analog front end.wsch");
        fs.writeFileSync(sheet, fs.readFileSync(sheet, "utf8").replace(/^\{"kind":"schematic"/, '{"kind":"schematic",'));
        await host.deliver(live, ["Analog front end.wsch"]);
        const shown = await live.page.waitForFunction(before => { const s = document.getElementById("status")?.textContent || ""; return s !== before && s; }, before, {timeout: 10000})
          .then(h => h.jsonValue(), () => null);
        if (shown) console.log("PASS a reload that fails is reported: " + JSON.stringify(shown));
        else {
          failures.push({seed: "damaged sheet"});
          console.error("FAIL a damaged sheet changed outside Waffle is not reported: the status bar still reads " + JSON.stringify(before) +
            ". A failed outside-change reload must reach the user (folder-project.js synchronize notifies \"diagnostic\").");
        }
      } finally { await live.close(); }
    }
    assert.equal(failures.length, 0, failures.length + " check(s) leave the open window different from what is on disk (above)");
  } finally {
    await browser.close(); server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
