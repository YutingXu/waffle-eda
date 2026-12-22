"use strict";
// Work belongs to the project and draft it was opened on. Every action of the command inventory (docs/headless-parity.json)
// and every context-menu entry with a job of its own runs on a board and on a sheet. When a dialog or a tool opens, text
// is typed into its first field and another draft of the project is opened; the same again with another project. The
// design that comes to the front stays what it was, whatever closes then and whatever is typed and pressed in what stays
// open. A dialog that closes says so in the status line. (A dialog may also hold the switch.)
// browser-drafts-switch.cjs has the same for a draft that another window opens.
// It takes two minutes: once per merge wave. ROWS=1 prints each row.
// Run: node tests/project/browser-work-scope.cjs [pattern of action names]
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");
const {actions} = require("../../docs/headless-parity.json");

// These open or leave a project themselves.
const LEAVES = /^(new|open|start-page|add-existing|recover|save.*|close|close-document|close-project|undo|redo)$/;
// Board revisions follows the draft in front and edits it. Live session closes by itself: joining one replaces the project.
const FOLLOWS = /^Board revisions/, SILENT = /^Live session/;
const only = process.argv[2] && new RegExp(process.argv[2]);

async function open(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  page.on("dialog", d => d.accept().catch(() => {}));
  page.on("filechooser", () => {});
  page.on("download", d => d.cancel().catch(() => {}));
  await page.addInitScript(() => {
    localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "always", "general.startPage": "never"}}));
    globalThis.open = () => null;
  });
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  await page.evaluate(async ([follows, silent]) => {
    const h = WaffleNavHost, FOLLOWS = new RegExp(follows), SILENT = new RegExp(silent), wait = ms => new Promise(done => setTimeout(done, ms));
    await WaffleLazy.need(["WaffleUIKit", "WaffleRevisionsUI", "WaffleUndoStore", "WaffleContextMenu", "WaffleCrossProbe", "WaffleToolSurface"]);
    const RV = await WaffleLazy.need("WaffleRevisionStore"), status = document.getElementById("status");
    const example = name => {
      const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"); project.name = name;
      board.items.push({id: "pour", kind: "polygon", layer: "Bottom", net: "GND", points: [[5, 5], [15, 5], [15, 15], [5, 15]]});
      return project;
    };
    const other = example("Other"), project = example("Drafts"); RV.start(project, {letter: "A"});
    await h.openProject(other, {dirty: false, forceNewSlot: true});
    const otherId = h.activeProjectId();
    await h.openProject(project, {dirty: false, forceNewSlot: true});
    const ownId = h.activeProjectId();
    const drafts = [RV.working(h.project()).id];
    h.edit(() => RV.newFrom(h.project()), "New revision", h.touchedAll);
    drafts.push(RV.working(h.project()).id);
    const place = () => h.activeProjectId() + " " + RV.working(h.project())?.id;
    const parked = () => drafts.find(id => id !== RV.working(h.project()).id), swap = () => WaffleRevisionsUI.switchDraft({}, parked());
    // A design as a save would write it.
    const design = ref => { const p = h.project(), {documents, library} = RV.designOf(p, ref || RV.working(p)?.id || "working"); return RV.canon({documents, library}); };
    await h.activateProject(otherId);
    const otherDesign = design();
    await h.activateProject(ownId);
    // The open dialogs and tools. (The palette's rows are other actions.)
    const surfaces = () => [...[...document.querySelectorAll("dialog[open]")].filter(d => !d.querySelector(".nav-palette-foot"))
      .map(d => ({d, name: d.getAttribute("aria-label") || d.querySelector("h1,h2")?.textContent || d.className, modal: d.matches(":modal")})),
      ...WaffleToolSurface.list().map(id => ({d: document.querySelector(`[data-tool-surface="${id}"]`), name: id, tool: id}))];
    const shown = n => !n.disabled && !n.readOnly && n.getClientRects().length;
    const type = d => {
      const field = [...d.querySelectorAll("input:not([type]),input[type=text],input[type=number],textarea")]
        .find(f => shown(f) && !/search|filter/i.test(f.placeholder + (f.getAttribute("aria-label") || "")));
      if (!field) return;
      field.focus(); field.select?.();
      document.execCommand("insertText", false, /^-?[\d.]+/.test(field.value) || field.type === "number" ? String(parseFloat(field.value || 1) + 1) : "Typed");
    };
    // Goes to the other project or draft. False when something holds the switch: a question, or a refusal.
    const leave = async route => {
      const from = place(), before = new Set(document.querySelectorAll("dialog[open]"));
      let done = false; Promise.resolve(route === "draft" ? swap() : h.activateProject(otherId)).catch(() => {}).then(() => { done = true; });
      const asked = () => [...document.querySelectorAll("dialog[open]")].some(d => !before.has(d));
      for (let i = 0; i < 100 && !done && !asked(); i++) await wait(10);
      return place() !== from;
    };
    globalThis.scopeTest = {
      entries(kind) {
        const doc = h.project().documents.find(d => d.kind === kind), out = [];
        for (const item of new Map(doc.items.map(i => [i.kind, i])).values()) out.push(...this.menu(doc, item).map(b => [b.textContent, item.kind]));
        WaffleContextMenu.close(false);
        return out;
      },
      menu(doc, item) {
        WaffleContextMenu.open(h, 300, 300, {hit: {item, doc, point: [item.x ?? item.points[0][0], item.y ?? item.points[0][1]]}});
        return [...document.querySelectorAll(".nav-menu-item[data-borrowed]")].filter(b => !b.disabled && b.getAttribute("aria-disabled") !== "true");
      },
      // One row: null when nothing opened, otherwise what opened and what was wrong.
      async run(kind, action, entry, route) {
        const doc = h.project().documents.find(d => d.kind === kind);
        if (h.currentId() !== doc.id) await h.selectDocument(doc.id);
        h.act("escape");
        const item = entry && doc.items.findLast(i => i.kind === entry), chosen = item ? [item.id] : doc.items.filter(i => i.kind === "part").slice(0, 3).map(i => i.id);
        h.select(chosen, chosen[0]);
        const before = new Set(surfaces().map(s => s.d)), opened = () => surfaces().filter(s => !before.has(s.d));
        if (item) this.menu(doc, item).find(b => b.textContent === action).click();
        else Promise.resolve(h.act(action)).catch(() => {});
        for (let i = 0; i < 40 && !opened().length && (i < 8 || /^Loading/.test(status.textContent)); i++) await wait(15);
        if (!opened().length) return null;
        await wait(40);
        const all = opened(), names = all.map(s => s.name), faults = [];
        if (all.length) type(all.at(-1).d);
        const stored = route === "draft" ? design(parked()) : otherDesign;
        const left = await leave(route);
        if (left) {
          await wait(20);
          const at = place(), edits = h.authoredRevision(), said = h.lastInfo();
          const closed = all.filter(s => s.modal && !s.d.open && !SILENT.test(s.name));
          this.closed = closed.length;
          if (closed.length && !/closed because/.test(said)) faults.push("“" + closed.at(-1).name + "” closed without a word: " + said);
          const same = what => {
            if (place() !== at) return false; // It opened another project or draft, as its button says.
            if (design() === stored && h.authoredRevision() === edits) return true;
            faults.push(what + " changed the design in front");
            return false;
          };
          if (same("Leaving")) for (const s of opened().reverse()) {
            if (FOLLOWS.test(s.name)) continue;
            type(s.d); document.activeElement?.blur();
            const buttons = [...s.d.querySelectorAll("button")].filter(b => shown(b) && !/cancel|close|export|browse|help|copy|file|import|open|reload|update|install|download/i.test(b.textContent + (b.getAttribute("aria-label") || "") + b.title));
            buttons.sort((a, b) => b.classList.contains("is-primary") - a.classList.contains("is-primary"));
            let good = same("Typing in “" + s.name + "”");
            for (const b of buttons.slice(0, 6)) {
              if (!good || !shown(b)) continue;
              const label = b.textContent || b.getAttribute("aria-label");
              b.click(); await wait(20); good = same("“" + label + "” of “" + s.name + "”");
            }
          }
        }
        for (const s of surfaces().reverse()) if (!before.has(s.d)) s.tool ? WaffleToolSurface.get(s.tool)?.close() : s.d.close();
        await wait(5);
        h.act("escape");
        const home = h.projects().some(p => p.id === ownId) && await h.activateProject(ownId) !== false && h.activeProjectId() === ownId;
        return {names, left, faults, closed: left ? this.closed : 0, spent: !home || !!faults.length};
      }
    };
  }, [FOLLOWS.source, SILENT.source]);
  return page;
}

async function walk(browser, kind) {
  const faults = [], count = {opened: 0, closed: 0, held: 0};
  let page = await open(browser);
  const run = async (name, entry, route) => {
    for (let attempt = 0; ; attempt++) {
      let timer, row;
      try {
        row = await Promise.race([page.evaluate(a => scopeTest.run(...a), [kind, name, entry, route]),
          new Promise((_, fail) => { timer = setTimeout(() => fail(Error("no answer in 12 s")), 12000); })]);
      } catch (error) { row = {spent: true, names: [], faults: attempt ? [error.message] : [], again: !attempt}; }
      finally { clearTimeout(timer); }
      if (row?.spent) { await page.close().catch(() => {}); page = await open(browser); }
      if (row?.again) continue;
      for (const fault of row?.faults || []) faults.push(`${kind} ${name} (${route}): ${fault}`);
      if (process.env.ROWS && row) console.log(kind, name, route, JSON.stringify(row));
      return row;
    }
  };
  const rows = [...actions.map(a => a.action).filter(a => !LEAVES.test(a)).map(a => [a]), ...(await page.evaluate(kind => scopeTest.entries(kind), kind))];
  for (const [name, entry] of rows.filter(([name]) => !only || only.test(name))) for (const route of ["draft", "project"]) {
    const row = await run(name, entry, route);
    if (!row) break;
    count.opened++; count.closed += row.closed || 0; count.held += !row.left;
  }
  await page.close();
  return {faults, count};
}

(async () => {
  const browser = await chromium.launch({headless: true, args: ["--use-mock-keychain"], ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try {
    const results = await Promise.all(["pcb", "schematic"].map(kind => walk(browser, kind)));
    assert.deepEqual(results.flatMap(r => r.faults), [], "work stays with the project and draft it was opened on");
    // Without these the walk says nothing.
    if (!only) for (const {count} of results) assert.ok(count.opened > 200 && count.closed > 100, "too few dialogs opened or closed: " + JSON.stringify(count));
    console.log("browser-work-scope: ok " + JSON.stringify(results.map(r => r.count)));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
