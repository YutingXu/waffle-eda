"use strict";

// One print path in real Chrome: BOM Print…, Messages › Export › Print…, the comparison's
// Export › Print… and File › Print… each end in exactly one WaffleHost.printPDF call (the
// macOS/Linux host's system print panel) with valid PDF bytes and a sensible job name. Mod+P
// over the BOM prints the BOM, not the document. Nothing prints through a hidden iframe.
// SHOTS=dir also saves the report Print dialog.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const zlib = require("node:zlib");

const appUrl = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const jobs = page => page.evaluate(() => window.__printJobs.splice(0));
async function stubHost(page) {
  await page.evaluate(() => {
    window.__printJobs = [];
    // Only printPDF: the rest of the app keeps its browser behaviour.
    window.WaffleHost = {printPDF: async (name, bytes) => {
      let text = ""; for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
      window.__printJobs.push({name, head: text.slice(0, 5), eof: /%%EOF\s*$/.test(text.slice(-32)), pages: (text.match(/\/Type\s*\/Page(?![s\w])/g) || []).length,
        iframes: document.querySelectorAll("iframe").length});
      return !window.__cancelPrint;
    }};
  });
}
function valid(job, name) {
  assert.match(job.name, name);
  assert.equal(job.head, "%PDF-");
  assert.ok(job.eof, "complete PDF");
  assert.ok(job.pages >= 1, "at least one page");
  assert.equal(job.iframes, 0, "no print iframe");
}
async function onePrintJob(page, name, label, timeout) {
  await page.waitForFunction(() => window.__printJobs.length >= 1, null, {timeout});
  await page.clock.runFor(150);
  const list = await jobs(page);
  assert.equal(list.length, 1, label + " prints once");
  valid(list[0], name);
}

async function reportDialog(page) {
  const d = page.locator("dialog.print-report-dialog[open]");
  await d.waitFor();
  await d.locator(".ui-thumb img").first().waitFor();
  return d;
}

async function bom(page) {
  await page.evaluate(() => WaffleNavHost.act("bom"));
  const b = page.locator("dialog.bom-dialog[open]");
  await b.locator(".ui-sheet-grid tbody tr.bom-line").first().waitFor();
  const opener = b.locator(".ui-split-foot").getByRole("button", {name: "Print…", exact: true});
  await opener.click();
  let d = await reportDialog(page);
  assert.equal(await d.locator(".ui-split-foot button.is-primary").textContent(), "Print…");
  assert.match(await d.locator(".ui-dialog-status").textContent(), /page/);
  if (process.env.SHOTS) { await page.evaluate(() => document.fonts.ready); await page.screenshot({path: path.join(process.env.SHOTS, "print-dialog-bom@2x.png")}); }
  await d.locator(".ui-split-foot").getByRole("button", {name: "Print…", exact: true}).click();
  await onePrintJob(page, /-BOM\.pdf$/, "BOM Print…");
  assert.match(await d.locator(".ui-dialog-status").textContent(), /Sent to the printer/);
  await page.keyboard.press("Escape");
  await page.locator("dialog.print-report-dialog").waitFor({state:"detached"});
  assert.ok(await opener.evaluate(node => new Promise(resolve =>
    requestAnimationFrame(() => resolve(node === document.activeElement)))), "Escape returns focus to the BOM Print button");

  // Mod+P over the BOM opens the BOM's print dialog; Mod+P in it prints.
  await b.locator(".ui-sheet-grid").click({position: {x: 40, y: 40}});
  await page.keyboard.press("ControlOrMeta+Alt+KeyP");
  d = await reportDialog(page);
  assert.equal(await page.locator("dialog.print-dialog:not(.print-report-dialog)[open]").count(), 0, "not the document Print dialog");
  await page.keyboard.press("ControlOrMeta+Alt+KeyP");
  await page.waitForFunction(() => window.__printJobs.length >= 1);
  const list = await jobs(page);
  assert.equal(list.length, 1); valid(list[0], /-BOM\.pdf$/);
  await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); });
  console.log("PASS BOM Print… and Mod+P print the BOM through printPDF");
}

async function messages(page) {
  await page.evaluate(async () => {
    const M = await WaffleLazy.need("WaffleMessages");
    M.show({info() {}}, {title: "Compile", group: "Compile", messages: [
      {class: "Error", document: "Sheet1", source: "ERC", text: "Net VCC has no driver"},
      {class: "Warning", document: "Sheet1", source: "ERC", text: "Unconnected pin U1-4"}]});
  });
  const panel = page.locator('.dock-body .msg-panel[data-dock-panel="messages"]');
  const compact = await panel.evaluate(node => new Promise(resolve => {
    const resize = new ResizeObserver(() => { resize.disconnect(); resolve(node.classList.contains("msg-compact")); });
    resize.observe(node);
  }));
  if (!compact) {
    await panel.locator(".msg-export > summary").click();
    await panel.locator(".msg-export-items").getByRole("button", {name: "Print…", exact: true}).click();
  } else {
    await panel.locator("button.msg-more").click();
    await page.getByRole("menuitem", {name: "Print…", exact: true}).click();
  }
  const d = await reportDialog(page);
  await d.locator(".ui-split-foot").getByRole("button", {name: "Print…", exact: true}).click();
  await onePrintJob(page, / messages\.pdf$/, "Messages Print…");
  await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); WaffleMessages.close(); });
  console.log("PASS Messages › Export › Print… prints through printPDF");
}

async function comparison(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleDiffView");
    const after = WaffleNavHost.project(), before = Waffle.clone(after);
    const part = before.documents[0].items.find(i => i.ref);
    part.ref = part.ref + "9";
    await WaffleDiffView.start({project: before, label: "Before"}, {project: after, label: "After"});
  });
  await page.locator("button.dv-export").click();
  await page.getByRole("menuitem", {name: "Print…", exact: true}).click();
  await onePrintJob(page, / compare .*\.pdf$/, "comparison Print…", 20000);
  await page.evaluate(() => WaffleDiffView.close());
  console.log("PASS comparison Export › Print… prints through printPDF");
}

async function filePrint(page) {
  await page.evaluate(() => WaffleNavHost.act("print"));
  const d = page.locator("dialog.print-dialog[open]");
  await d.waitFor();
  await d.locator(".ui-thumb img").first().waitFor();
  if (process.env.SHOTS) { await page.evaluate(() => document.fonts.ready); await page.screenshot({path: path.join(process.env.SHOTS, "print-dialog-file@2x.png")}); }
  // The preview draws no line thinner than a screen pixel, small or enlarged; the printed page keeps its own widths.
  const thinnest = img => img.evaluate(async i => {
    await i.decode();
    const text = await (await fetch(i.src)).text(), svg = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
    return Math.min(...[...svg.querySelectorAll("[stroke-width]")].map(n => +n.getAttribute("stroke-width"))) * i.clientWidth / +svg.getAttribute("viewBox").split(" ")[2] * devicePixelRatio;
  });
  const small = await thinnest(d.locator(".ui-thumb img").first());
  await d.locator(".ui-thumb").first().click();
  const large = await thinnest(d.locator(".print-zoom img"));
  assert.ok(small > .97 && large > .97, "the thinnest line of a previewed page is a screen pixel: " + small + ", enlarged " + large);
  // It stays so in a smaller window.
  const before = page.viewportSize(), sources = () => d.locator(".ui-thumb img, .print-zoom img").evaluateAll(all => all.map(i => i.src).join()), was = await sources();
  await page.setViewportSize({width: 900, height: 500});
  await page.waitForFunction(old => [...document.querySelectorAll(".print-dialog .ui-thumb img, .print-dialog .print-zoom img")].map(i => i.src).join() !== old, was);
  const less = [await thinnest(d.locator(".ui-thumb img").first()), await thinnest(d.locator(".print-zoom img"))];
  assert.ok(less.every(w => w > .97), "nor thinner once the window is smaller: " + less);
  await page.setViewportSize(before);
  await d.locator(".print-zoom").click();
  await d.locator(".ui-split-foot").getByRole("button", {name: "Print…", exact: true}).click();
  await onePrintJob(page, /\.pdf$/, "File › Print…", 20000);
  const status = d.locator(".ui-dialog-status");
  assert.equal(await status.textContent(), "Sent to the printer.");
  await page.evaluate(() => { window.__cancelPrint = true; });
  await page.keyboard.press("ControlOrMeta+Alt+KeyP");
  await status.filter({hasText: /^\d+ pages? · /}).waitFor();
  const cancelled = await jobs(page);
  assert.equal(cancelled.length, 1, "a cancelled native print is one job");
  valid(cancelled[0], /\.pdf$/);
  await page.evaluate(() => { window.__cancelPrint = false; });
  await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); });
  console.log("PASS File › Print… and Mod+P use printPDF, and a cancelled one says nothing");
}

async function printVariants(page) {
  const thumbSvgs = async d => {
    const urls = await d.locator(".ui-thumb img").evaluateAll(imgs => imgs.map(i => i.src));
    return page.evaluate(list => Promise.all(list.map(u => fetch(u).then(r => r.text()))), urls);
  };
  const crossCount = svg => (svg.match(/opacity="0\.45"/g) || []).length;
  const waitRefresh = async (d, prevUrl) => {
    await page.clock.runFor(220);
    await page.waitForFunction(old => {
      const img = document.querySelector("dialog.print-dialog[open] .ui-thumb img");
      return img && img.src && img.src !== old;
    }, prevUrl);
  };

  const variantSelect = d => d.getByRole("combobox", {name: "Variant", exact: true});

  // 1. Variant-less project: no Variant selector, checkbox visible and checked by default.
  await page.evaluate(() => WaffleNavHost.act("print"));
  let d = page.locator("dialog.print-dialog[open]");
  await d.waitFor();
  await d.locator(".ui-thumb img").first().waitFor();
  assert.equal(await variantSelect(d).count(), 0, "no Variant select without variants");
  const nfCheckNoVar = d.getByLabel("Cross out not-fitted parts", {exact: true});
  assert.equal(await nfCheckNoVar.isChecked(), true, "Cross out not-fitted parts defaults on");
  await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); });

  // 2. Project with assembly variants: Variant selector appears, defaults to active variant, live SVG crosses update.
  const variantIds = await page.evaluate(async () => {
    const V = await WaffleLazy.need("WaffleVariants"), p = WaffleNavHost.project();
    const sch = p.documents.find(doc => doc.kind === "schematic");
    const keys = ["R2", "U1"].map(ref => V.keyOf(sch.items.find(i => i.kind === "part" && i.ref === ref)));
    const lite = V.create(p, {name: "Lite"}), pro = V.create(p, {name: "Pro"});
    V.setParts(p, lite.id, keys, {fitted: false});
    V.setActive(p, lite.id);
    return {lite: lite.id, pro: pro.id};
  });

  await page.evaluate(() => WaffleNavHost.act("print"));
  d = page.locator("dialog.print-dialog[open]");
  await d.waitFor();
  await d.locator(".ui-thumb img").first().waitFor();

  const variantSel = variantSelect(d);
  const nfCheck = d.getByLabel("Cross out not-fitted parts", {exact: true});
  assert.equal(await variantSel.count(), 1, "Variant select shown when project has variants");
  assert.equal(await variantSel.inputValue(), variantIds.lite, "Variant defaults to active variant");
  assert.deepEqual(
    await variantSel.locator("option").allTextContents(),
    ["Base design", "Lite", "Pro"]
  );

  // Under Lite, schematic (page 0) and PCB Top (page 1) previews show not-fitted crosses.
  let svgs = await thumbSvgs(d);
  assert.ok(crossCount(svgs[0]) >= 2, "schematic SVG preview shows crosses for Lite (" + crossCount(svgs[0]) + ")");
  assert.ok(crossCount(svgs[1]) >= 2, "PCB Top SVG preview shows crosses for Lite (" + crossCount(svgs[1]) + ")");

  // Switching to Base design removes crosses live.
  let prev = await d.locator(".ui-thumb img").first().getAttribute("src");
  await variantSel.selectOption("");
  await waitRefresh(d, prev);
  svgs = await thumbSvgs(d);
  assert.equal(crossCount(svgs[0]), 0, "Base design schematic preview has no crosses");
  assert.equal(crossCount(svgs[1]), 0, "Base design PCB Top preview has no crosses");

  // Switching back to Lite restores crosses live.
  prev = await d.locator(".ui-thumb img").first().getAttribute("src");
  await variantSel.selectOption(variantIds.lite);
  await waitRefresh(d, prev);
  svgs = await thumbSvgs(d);
  assert.ok(crossCount(svgs[0]) >= 2 && crossCount(svgs[1]) >= 2, "switching back to Lite restores crosses");

  // Toggling "Cross out not-fitted parts" off removes crosses live while keeping Lite selected.
  prev = await d.locator(".ui-thumb img").first().getAttribute("src");
  await nfCheck.uncheck();
  await waitRefresh(d, prev);
  svgs = await thumbSvgs(d);
  assert.equal(crossCount(svgs[0]), 0, "unchecking hides schematic crosses");
  assert.equal(crossCount(svgs[1]), 0, "unchecking hides PCB Top crosses");

  // Re-checking restores crosses.
  prev = await d.locator(".ui-thumb img").first().getAttribute("src");
  await nfCheck.check();
  await waitRefresh(d, prev);
  svgs = await thumbSvgs(d);
  assert.ok(crossCount(svgs[0]) >= 2 && crossCount(svgs[1]) >= 2, "re-checking restores crosses");

  // localStorage must NOT persist variant across projects.
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("atrium.print.v1") || "{}"));
  assert.equal("variant" in stored, false, "variant is not persisted to localStorage");
  await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); });

  // 3. Reopening Print on a variant-less project must not throw on a stale variant.
  await page.evaluate(() => {
    const p = WaffleNavHost.project();
    delete p.variants;
    delete p.activeVariant;
    WaffleNavHost.act("print");
  });
  d = page.locator("dialog.print-dialog[open]");
  await d.waitFor();
  await d.locator(".ui-thumb img").first().waitFor();
  assert.equal(await variantSelect(d).count(), 0, "Variant select hidden again on variant-less project");
  assert.match(await d.locator(".ui-dialog-status").textContent(), /page/, "renders cleanly without stale-variant error");
  await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); });
  console.log("PASS Print dialog Variant selector, live not-fitted preview crosses, and clean reopen");
}

function inspectPdf(bytes) {
  const buf = Buffer.from(bytes), raw = buf.toString("latin1");
  let searchable = false;
  const re = /(\d+) 0 obj\n(<<[\s\S]*?>>)\nstream\n/g;
  for (let m; (m = re.exec(raw)); ) {
    const dict = m[2], lenMatch = /\/Length\s+(\d+)/.exec(dict);
    if (!lenMatch) continue;
    const start = re.lastIndex, len = Number(lenMatch[1]);
    const slice = buf.subarray(start, start + len);
    re.lastIndex = start + len;
    let streamText = "";
    if (/\/Filter\s+\/FlateDecode\b/.test(dict)) {
      try { streamText = zlib.inflateSync(slice).toString("latin1"); } catch { continue; }
    } else streamText = slice.toString("latin1");
    if (/\b3 Tr\b/.test(streamText)) searchable = true;
  }
  return {
    head: raw.slice(0, 5),
    eof: /%%EOF\s*$/.test(raw.slice(-32)),
    ocProperties: raw.includes("/OCProperties"),
    popupNotes: /\/Subtype\s+\/Text\b/.test(raw),
    links: /\/Subtype\s+\/Link\b/.test(raw),
    searchable
  };
}

async function smartPdfDialog(page) {
  // Confirm no notebook preference is enabled.
  const notebookPref = await page.evaluate(() => globalThis.WafflePrefs?.get?.("labs.notebook"));
  assert.equal(notebookPref, undefined, "no labs.notebook preference required");

  await page.evaluate(() => {
    window.__exportedPdfs = [];
    window.WaffleHost.exportFile = async (name, bytes) => {
      const u8 = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
      let bin = "";
      for (let i = 0; i < u8.length; i += 8192) bin += String.fromCharCode(...u8.subarray(i, i + 8192));
      window.__exportedPdfs.push({name, b64: btoa(bin)});
      return true;
    };
  });

  const exportOne = async d => {
    await page.evaluate(() => { window.__exportedPdfs.length = 0; });
    await d.locator(".ui-split-foot").getByRole("button", {name: "Export PDF…", exact: true}).click();
    await page.waitForFunction(() => window.__exportedPdfs.length >= 1 && /^Exported /.test(document.querySelector("dialog.print-dialog[open] .ui-dialog-status")?.textContent || ""), null, {timeout: 20000});
    const file = await page.evaluate(() => window.__exportedPdfs.pop());
    assert.match(file.name, /\.pdf$/);
    const info = inspectPdf(Buffer.from(file.b64, "base64"));
    assert.equal(info.head, "%PDF-");
    assert.ok(info.eof, "exported PDF ends with %%EOF");
    return info;
  };

  // Open Export PDF dialog: all three Smart PDF controls are visible and checked by default.
  await page.evaluate(() => WaffleNavHost.act("export-pdf"));
  const d = page.locator("dialog.print-dialog[open]");
  await d.waitFor();
  await d.locator(".ui-thumb img").first().waitFor();

  const linksCheck = d.getByLabel("Links and bookmarks (Smart PDF)", {exact: true});
  const layersCheck = d.getByLabel("Viewer layers", {exact: true});
  const notesCheck = d.getByLabel("Part property notes", {exact: true});
  const searchCheck = d.getByLabel("Searchable text", {exact: true});

  assert.equal(await linksCheck.isChecked(), true, "Links and bookmarks defaults on");
  assert.equal(await layersCheck.isChecked(), true, "Viewer layers defaults on");
  assert.equal(await notesCheck.isChecked(), true, "Part property notes defaults on");
  assert.equal(await searchCheck.isChecked(), true, "Searchable text defaults on");

  // Default export includes all Smart PDF structures.
  let info = await exportOne(d);
  assert.equal(info.ocProperties, true, "default export includes /OCProperties");
  assert.equal(info.popupNotes, true, "default export includes /Subtype /Text");
  assert.equal(info.links, true, "default export includes /Subtype /Link");
  assert.equal(info.searchable, true, "default export includes 3 Tr searchable text");

  // Unchecking "Links and bookmarks (Smart PDF)" must keep "Part property notes" checked AND effective.
  await linksCheck.uncheck();
  assert.equal(await notesCheck.isChecked(), true, "Part property notes stays visually checked when links are unchecked");
  info = await exportOne(d);
  assert.equal(info.links, false, "unchecking links suppresses /Subtype /Link");
  assert.equal(info.popupNotes, true, "Part property notes remains effective when links are unchecked");
  assert.equal(info.ocProperties, true, "Viewer layers remains effective when links are unchecked");
  assert.equal(info.searchable, true, "Searchable text remains effective when links are unchecked");
  await linksCheck.check();

  // Unchecking "Viewer layers" removes /OCProperties while keeping notes and searchable text.
  await layersCheck.uncheck();
  info = await exportOne(d);
  assert.equal(info.ocProperties, false, "unchecking Viewer layers removes /OCProperties");
  assert.equal(info.popupNotes, true, "unchecking Viewer layers keeps /Subtype /Text");
  assert.equal(info.searchable, true, "unchecking Viewer layers keeps 3 Tr");
  await layersCheck.check();

  // Unchecking "Part property notes" removes /Subtype /Text while keeping layers, links, and searchable text.
  await notesCheck.uncheck();
  info = await exportOne(d);
  assert.equal(info.popupNotes, false, "unchecking Part property notes removes /Subtype /Text");
  assert.equal(info.ocProperties, true, "unchecking Part property notes keeps /OCProperties");
  assert.equal(info.links, true, "unchecking Part property notes keeps /Subtype /Link");
  assert.equal(info.searchable, true, "unchecking Part property notes keeps 3 Tr");
  await notesCheck.check();

  // Unchecking "Searchable text" removes 3 Tr while keeping layers, notes, and links.
  await searchCheck.uncheck();
  info = await exportOne(d);
  assert.equal(info.searchable, false, "unchecking Searchable text removes 3 Tr");
  assert.equal(info.ocProperties, true, "unchecking Searchable text keeps /OCProperties");
  assert.equal(info.popupNotes, true, "unchecking Searchable text keeps /Subtype /Text");
  assert.equal(info.links, true, "unchecking Searchable text keeps /Subtype /Link");
  await searchCheck.check();

  await page.evaluate(() => {
    for (const x of document.querySelectorAll("dialog[open]")) x.close();
    delete window.WaffleHost.exportFile;
  });

  // Print dialog also displays all three Smart PDF checkboxes checked by default.
  await page.evaluate(() => WaffleNavHost.act("print"));
  const pd = page.locator("dialog.print-dialog[open]");
  await pd.waitFor();
  await pd.locator(".ui-thumb img").first().waitFor();
  assert.equal(await pd.getByLabel("Viewer layers", {exact: true}).isChecked(), true);
  assert.equal(await pd.getByLabel("Part property notes", {exact: true}).isChecked(), true);
  assert.equal(await pd.getByLabel("Searchable text", {exact: true}).isChecked(), true);
  await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); });
  console.log("PASS Print / Export PDF dialog Smart PDF checkboxes independently control layers, pop-up notes, and searchable text");
}

async function slideCleanup(page) {
  const results = await page.evaluate(async () => {
    const project = WaffleNavHost.project(), sheet = project.documents.find(d => d.kind === "schematic");
    const job = {documentId:sheet.id, camera:{cx:0,cy:0,scale:1}, viewport:{pixelWidth:123,pixelHeight:89}};
    const proto = CanvasRenderingContext2D.prototype, draw = proto.drawImage, results = [];
    try {
      for (const failure of ["paint", "encode", "none"]) {
        let target, sub, result;
        proto.drawImage = function(image, ...args) {
          if (this.canvas.width === 123 && this.canvas.height === 89) {
            target = this.canvas;
            sub = image;
            if (failure === "paint") throw Error("Paint failed");
            if (failure === "encode") target.toBlob = callback => callback(null);
          }
          return draw.call(this, image, ...args);
        };
        try {
          const slide = await WafflePrint.renderPresentationSlide(project,job,{width:123,height:89});
          result = slide.png[0];
        } catch (error) { result = error.message; }
        results.push([result, target?.width, target?.height, sub?.width, sub?.height]);
      }
    } finally { proto.drawImage = draw; }
    return results;
  });
  assert.deepEqual(results, [["Paint failed",1,1,1,1],["The slide image could not be encoded.",1,1,1,1],[137,1,1,1,1]]);
}

// Switch documents after the dialog has opened and the user has started exporting.
async function delayedExports(page) {
  const saved = await page.evaluate(async () => {
    const host = WaffleNavHost, lazy = WaffleLazy, shell = WaffleShell, saved = [];
    await lazy.need(["WafflePrintUI", "WaffleFabOutputs", "WaffleUIKit"]);
    const board = host.project().documents.find(d => d.kind === "pcb"), sheet = host.project().documents.find(d => d.kind === "schematic");
    for (const pdf of [true, false]) for (const change of [true, false]) {
      await host.selectDocument(board.id);
      let run, pause, resume;
      const started = new Promise(resolve => { pause = resolve; });
      const wait = () => new Promise(resolve => { resume = resolve; pause(); });
      const ctx = {...WaffleProjectSession.command(host), pdfProviders:{loadNotebookModules:wait},
        exportFile:async name => { saved.push([name.split(".").pop(), change]); return !pdf; }};
      let dialog;
      try {
        globalThis.WaffleShell = {...shell, dialog(options) {
          run = options.actions.find(a => a.role === "primary").run;
          return shell.dialog(options);
        }};
        dialog = pdf ? await WafflePrintUI.open(ctx,{mode:"pdf"}) : await WaffleFabOutputs.open(ctx);
        if (!pdf) globalThis.WaffleLazy = {...lazy, need:(name, opts) => name === "WaffleTranslatorClient"
          ? {export:async () => { await wait(); return {files:[{name:"test.GTL",text:"test"}],details:{packageName:"test.zip",options:{date:new Date()}}}; }}
          : lazy.need(name, opts)};
        const pending = run(dialog, new AbortController().signal);
        await Promise.race([started, pending.then(() => {throw Error("Export did not reach preparation");})]);
        if (change) await host.selectDocument(sheet.id);
        resume();
        await pending;
        if (pdf && !change && /Working|cancel/.test(dialog.querySelector(".ui-dialog-status")?.textContent)) {
          throw Error("Cancelled PDF export must leave the working state");
        }
      } finally {
        globalThis.WaffleShell = shell;
        globalThis.WaffleLazy = lazy;
        dialog?.close();
      }
    }
    return saved;
  });
  assert.deepEqual(saved, [["pdf", false], ["zip", false]]);
}

module.exports = async function printUnify(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, deviceScaleFactor: 2, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => d.dismiss());
  page.setDefaultTimeout(10000);
  try {
    await page.clock.install();
    await page.goto(appUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    // The initial untitled project already has two documents. Wait for the demo board.
    await page.locator("#doc-name").filter({hasText:"Sensor board"}).waitFor();
    await stubHost(page);
    // Mod+P is Quick open since 2026-11-23; a user binding for Print keeps the context print (reports, dialogs).
    await page.evaluate(() => WaffleKeymap.setBindings("print", ["Mod+Alt+P"]));
    await bom(page);
    await messages(page);
    await comparison(page);
    await filePrint(page);
    await printVariants(page);
    await smartPdfDialog(page);
    await delayedExports(page);
    await slideCleanup(page);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({channel: "chrome", headless: true});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
