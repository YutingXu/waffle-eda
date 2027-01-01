"use strict";

// The cases exercise real state-dependent editor forms, layered dialogs and an
// actual native fixture. Only their input files and editor selection are seeded.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {existsSync} = require("node:fs");
const path = require("node:path");
const {assertLauncher} = require("./dialog-geometry.cjs");

const workshop = path.join(__dirname, "../fixtures/format-2/workshop");
const manifest = "Reference.waffle";

async function memberBytes(root, prefix = "") {
  const files = [];
  for (const member of await fs.readdir(path.join(root, prefix), {withFileTypes:true})) {
    const name = path.posix.join(prefix, member.name);
    if (member.isDirectory()) files.push(...await memberBytes(root, name));
    else if (member.isFile()) files.push({name, data:(await fs.readFile(path.join(root, name))).toString("base64")});
  }
  return files;
}

function cases(page) {
  const dialog = name => page.getByRole("dialog", {name, exact:typeof name === "string"});
  const button = (scope, name) => scope.getByRole("button", {name, exact:true});
  const run = async action => page.evaluate(action => { WaffleNavHost.act(action); }, action);
  const select = async (kind, item = null) => {
    const changed = await page.evaluate(async ({kind, item}) => {
      const host = WaffleNavHost, ref = host.documentRefs().find(doc => doc.kind === kind);
      if (!ref) return false;
      await host.selectDocument(ref.id);
      const doc = host.doc();
      if (doc.id !== ref.id) return false;
      const choice = item && doc.items.find(candidate => candidate.kind === item);
      if (item && !choice) return false;
      host.select(choice ? [choice.id] : []);
      return true;
    }, {kind, item});
    assert.ok(changed, `The fixture needs an available ${kind} ${item ?? "document"}.`);
  };
  // The suite's demo project again, after a fixture that opened another project.
  const demo = () => page.evaluate(() => WaffleNavHost.replaceProject(structuredClone(globalThis.geometryDemoProject), {force:true, dirty:false}));
  // A command that loads its module first, as the menus do.
  const runLoaded = action => page.evaluate(async action => {
    const host = WaffleNavHost, dependencies = WaffleLazy.forAction(action, host.doc().kind);
    if (dependencies) await WaffleLazy.need(dependencies);
    host.act(action);
  }, action);
  // Properties, shown from the Window menu when the right dock is hidden.
  const showInspector = async () => {
    const inspector = page.locator("#inspector");
    if (!await inspector.isVisible()) {
      const windowMenu = page.locator('.work-menu[data-menu="window"]');
      const panels = windowMenu.locator("#sub-window-panels");
      await windowMenu.locator(":scope > summary").click();
      await panels.locator(":scope > button.submenu-trigger").click();
      await panels.locator('[data-action="toggle-right"]').click();
      await inspector.waitFor();
    }
    return inspector;
  };
  const openFor = async (kind, item, action, title) => {
    await select(kind, item);
    await run(action);
    const target = dialog(title);
    await target.waitFor();
    return target;
  };
  const assertMeasures = async target => {
    const layouts = await target.locator(".ui-field-measure:visible:has(input.ui-field-number)").evaluateAll(nodes => nodes.map(node => {
      const input = node.querySelector("input"), unit = node.querySelector(".ui-field-unit");
      // Where the library puts the unit inside the field, the measure is the field's box (it has the border and the input
      // none) and holds the unit; elsewhere the unit follows the field.
      const drawn = n => parseFloat(getComputedStyle(n).borderLeftWidth) > 0, inside = drawn(node) && !drawn(input);
      const field = (inside ? node : input).getBoundingClientRect(), marker = unit.getBoundingClientRect();
      return {
        name:input.getAttribute("aria-label") || input.labels?.[0]?.textContent?.trim(), inside, width:field.width, height:field.height,
        gap:inside ? field.right - marker.right : marker.left - field.right,
        targetHeight:(input.closest("label, .ui-prop-row") || node.parentElement).getBoundingClientRect().height,
        touch:matchMedia("(any-pointer:coarse)").matches,
      };
    }));
    assert.ok(layouts.length, "The form has a numeric Field with a unit.");
    for (const layout of layouts) {
      assert.equal(layout.height, 28, `${layout.name} Field height`);
      if (layout.inside) assert.ok(layout.gap >= 0 && layout.gap <= 12, `${layout.name} unit stays inside the field (${layout.gap})`);
      else {
        assert.equal(layout.width, 80, `${layout.name} numeric width`);
        assert.equal(layout.gap, 4, `${layout.name} external unit gap`);
      }
      if (layout.touch) assert.ok(layout.targetHeight >= 44, `${layout.name} touch label height`);
    }
  };
  const hasReportPrint = existsSync(path.join(__dirname,"../../app/packages/fab-outputs/print-report.js"));
  const reportPrint = {
    name:"Print a Bill of Materials using the shared report dialog",
    async open() {
      const bom = await openFor("pcb",null,"bom",/^Bill of materials/);
      await button(bom,"Print…").click();
      const target = page.locator("dialog.print-report-dialog[open]");
      await target.getByRole("combobox",{name:"Paper",exact:true}).waitFor();
      await target.locator(".ui-thumb img").first().waitFor();
    },
  };
  // The demo board with a sheet repeated as two channels, its parts and channel rooms synced to the board (Update
  // board from channels): the state the board-level channel designators and Copy room formats need.
  const repeatedChannels = async (count = 2) => {
    await page.evaluate(async count => {
      await WaffleLazy.need(["WaffleSchObjects", "WaffleMultichannelUI", "WaffleRooms"]);
      const host = WaffleNavHost, project = structuredClone(globalThis.geometryDemoProject);
      const sheet = project.documents.find(doc => doc.kind === "schematic"), part = sheet.items.find(item => item.kind === "part");
      const channel = Waffle.sheet("schematic", "Channel");
      channel.items.push({...structuredClone(part), id:Waffle.id(), ref:"R101", link:Waffle.id(), x:0, y:0});
      sheet.items.push({...WaffleSchObjects.make("sheetsymbol", [200, 0], {name:`Repeat(CH,1,${count})`, sheet:channel.id}), id:Waffle.id()});
      project.documents.push(channel);
      await host.replaceProject(project, {force:true, dirty:false});
      await host.selectDocument(project.documents.find(doc => doc.kind === "pcb").id);
      host.act("mc-sync");
    }, count);
    await page.waitForFunction(count => (WaffleNavHost.doc().rooms || []).length >= count, count);
  };
  // What a button said is in the window, whole, with nothing over it.
  const assertRead = async (notice, name) => {
    await notice.waitFor();
    assert.deepEqual(await notice.evaluate(node => {
      const box = node.getBoundingClientRect(), x = box.left + box.width / 2;
      return {cut:[node, ...node.querySelectorAll("*")].some(n => n.scrollWidth > n.clientWidth + 1 && n.clientWidth),
        seen:[box.top + 2, box.bottom - 2].every(y => node.contains(document.elementFromPoint(x, y)))};
    }), {cut:false, seen:true}, `${name}: its answer cannot be read`);
  };
  // The dialogs that share a constructor with a surface now on the builder keep their own fixture.
  const siblings = [
    {
      name:"Board-level channel designators for a repeated sheet",
      async open() {
        await repeatedChannels();
        await runLoaded("board-channel-overrides");
        await dialog("Board-level channel designators").getByRole("searchbox").waitFor();
      },
      finish:demo,
    },
    {
      // A finger's rows are taller: the results still show as they arrive.
      name:"Find and replace text with results in sight",
      async open() {
        await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(doc => doc.kind === "pcb").id));
        await runLoaded("find-replace");
        const target = page.locator("[data-tool-surface=find-replace]");
        await target.locator(".fr-find").fill("R");
        await target.locator(".ui-list .ui-row").first().waitFor();
        await target.getByRole("button", {name:"Find all", exact:true}).click();
        // (the worker's answer replaces the rows: the row is found and measured in one go)
        const {past} = await (await page.waitForFunction(() => {
          const tool = document.querySelector("[data-tool-surface=find-replace]"), row = tool?.querySelector(".ui-list .ui-row");
          return row?.checkVisibility() && {past:row.getBoundingClientRect().bottom - tool.querySelector(".ui-tool-foot").getBoundingClientRect().top};
        })).jsonValue();
        assert.ok(past <= 0, `The first result ends ${past} px under the footer`);
      },
    },
    {
      // While Annotate is off, the footer names the buttons that give it work, in order.
      name:"Annotate schematics says how to start",
      async open() {
        await demo();
        await page.evaluate(async () => {
          const host = WaffleNavHost;
          await host.selectDocument(host.project().documents.find(doc => doc.kind === "schematic").id);
          const [first, second, third] = host.doc().items.filter(item => item.kind === "part");
          host.edit(() => { second.ref = first.ref; third.ref = third.ref.replace(/\d+$/, "?"); });
        });
        await runLoaded("annotate");
        const target = dialog("Annotate schematics"), accept = target.getByRole("button", {name:"Annotate", exact:true});
        assert.ok(await accept.isDisabled());
        const said = await target.locator(".ui-status-text").textContent();
        const named = (await target.locator(".ui-workspace-stage button").allTextContents()).filter(name => said.includes(name)).sort((a, b) => said.indexOf(a) - said.indexOf(b));
        for (const name of named) await target.getByRole("button", {name, exact:true}).click();
        assert.ok(await accept.isEnabled(), `“${said}” does not lead to Annotate`);
        assert.doesNotMatch(await target.locator(".ui-status-text").textContent(), /unannotated|duplicated/);
        await target.getByRole("button", {name:"Close", exact:true}).click();
        // Duplicates on a sheet that is off: nothing in the list is locked, so the reason is the sheet.
        await demo();
        await page.evaluate(async () => {
          await WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(doc => doc.kind === "schematic").id);
          const host = WaffleNavHost, part = host.doc().items.find(item => item.kind === "part"), sheet = Waffle.sheet("schematic", "Power");
          for (const x of [0, 30]) sheet.items.push({...structuredClone(part), id:Waffle.id(), link:Waffle.id(), ref:"R90", x, y:0});
          host.edit(() => { host.project().documents.push(sheet); });
        });
        await runLoaded("annotate");
        await target.getByLabel("Annotate Power", {exact:true}).uncheck();
        assert.match(await target.locator(".ui-status-text").textContent(), /duplicates are on sheets or parts left out/);
        await target.getByRole("button", {name:"All off", exact:true}).click();
        assert.equal(await target.locator(".ui-status-text").textContent(), await target.locator(".ann-changes-table .ui-empty").textContent());
        await target.getByRole("button", {name:"All on", exact:true}).click();
      },
      finish:demo,
    },
    {
      // Four buttons leave the footer no room, so the answer to one stands whole in the window, however many channels
      // there are and wherever the window is scrolled.
      name:"Multichannel answers its buttons",
      async open() {
        await repeatedChannels(32);
        await runLoaded("multichannel");
        const target = dialog("Multichannel");
        for (const name of ["Update board from channels", "Apply naming"]) {
          await target.evaluate((node, end) => { node.scrollTop = end ? node.scrollHeight : 0; }, name === "Apply naming");
          await target.getByRole("button", {name, exact:true}).click();
          await assertRead(target.locator(".ui-notice"), name);
        }
      },
      finish:demo,
    },
    {
      name:"Copy room formats between channel rooms",
      async open() {
        await repeatedChannels();
        await runLoaded("room-replicate");
        await run("room-replicate"); // A second command while the first loads opens no second window.
        await dialog("Copy room formats").getByRole("combobox", {name:"Reference room", exact:true}).waitFor();
      },
      finish:demo,
    },
    {
      name:"Save a captured layout block",
      async open() {
        await select("pcb");
        await runLoaded("blocks");
        await button(dialog("Layout blocks"), "Capture area").click();
        await page.evaluate(() => { WaffleBlocks.canvasClick([-100, -100]); WaffleBlocks.canvasClick([100, 100]); });
        await dialog("Save layout block").getByRole("textbox").waitFor();
      },
    },
    {
      // The list of nets is long: the refusal shows where the window stands, at the button that was pressed.
      name:"Place a layout block with two nets on one",
      async open() {
        await select("pcb");
        await page.evaluate(async () => {
          const B = await WaffleLazy.need("WaffleBlocks"), host = WaffleNavHost, board = host.doc();
          const via = board.items.find(item => item.kind === "via") ?? {kind:"via", diameter:.6, drill:.3, fromLayer:"Top", toLayer:"Bottom"};
          host.edit(() => { for (let n = 0; n < 36; n++) board.items.push({...structuredClone(via), id:Waffle.id(), net:"N" + n, x:500 + n * 2, y:500}); });
          const block = B.capture(board, host.defs(), [490, 490], [600, 510], "Many nets");
          host.edit(() => { host.project().layoutBlocks = [{...block, id:Waffle.id()}]; });
        });
        await runLoaded("blocks");
        await dialog("Layout blocks").getByText("Many nets", {exact:true}).hover();
        await dialog("Layout blocks").getByRole("button", {name:"Place", exact:true}).click();
        const target = dialog("Place Many nets");
        await target.locator("details > summary").click();
        const nets = target.getByRole("combobox", {name:/^Connect /});
        for (const at of [34, 35]) await nets.nth(at).selectOption("N1");
        await nets.last().scrollIntoViewIfNeeded();
        await target.getByRole("button", {name:"Choose position", exact:true}).click();
        await assertRead(target.locator(".ui-notice"), "Choose position");
      },
      finish:demo,
    },
    {
      name:"Describe an assembly variant",
      async open() {
        await page.evaluate(async () => {
          await WaffleLazy.need("WaffleVariants");
          const host = WaffleNavHost;
          host.edit(() => WaffleVariants.create(host.project(), {name:"Low cost"}));
          host.act("variants");
        });
        await dialog("Variant management").locator(".ui-manager-side .ui-row").filter({hasText:"Low cost"}).click({button:"right"});
        await page.getByRole("menuitem", {name:"Edit description…", exact:true}).click();
        await dialog("Description · Low cost").getByRole("textbox").waitFor();
      },
      finish:demo,
    },
    // A circuit repeated as channels on the demo sheet (Repeat as channels, as tests/schematic/browser-channels.js
    // commits it): its group card, and the guard a delete in a linked channel raises.
    {
      name:"Channel group card of a repeated circuit",
      async open() {
        await select("schematic");
        await page.evaluate(async () => {
          const C = await WaffleLazy.need("WaffleSchChannels"), host = WaffleNavHost, doc = host.doc();
          const parts = doc.items.filter(item => item.kind === "part").slice(0, 2).map(item => item.id);
          host.edit(() => C.applyPlan(host.project(), doc, C.buildPlan(host.project(), doc, host.defs(), parts, {count:2, wrapFrames:true})), "Repeat");
          const group = doc.channelGroups[0];
          C.openGroupPopover(group.id, group.channels[0].id);
        });
        await page.locator('.sch-channels-card[aria-label^="Channels"]').waitFor();
      },
      finish:demo,
    },
    {
      name:"Delete in a linked channel",
      async open() {
        await select("schematic");
        await page.evaluate(async () => {
          const C = await WaffleLazy.need("WaffleSchChannels"), host = WaffleNavHost, doc = host.doc();
          const parts = doc.items.filter(item => item.kind === "part").slice(0, 2).map(item => item.id);
          host.edit(() => C.applyPlan(host.project(), doc, C.buildPlan(host.project(), doc, host.defs(), parts, {count:2, wrapFrames:true})), "Repeat");
          const linked = doc.channelGroups[0].channels.find(channel => channel.role !== "master");
          host.select([doc.items.find(item => item.kind === "part" && C.findOwner(doc, item.id)?.channel?.id === linked.id).id]);
          host.act("delete");
        });
        await dialog(/ is linked to /).getByRole("button", {name:"Cancel", exact:true}).waitFor();
      },
      finish:demo,
    },
    {
      name:"Smart paste of copied net labels",
      async open() {
        await select("schematic");
        await page.evaluate(() => {
          const host = WaffleNavHost;
          host.select(host.doc().items.filter(item => item.kind === "netlabel").map(item => item.id));
          host.act("copy");
        });
        await runLoaded("sch-smart-paste");
        await dialog("Smart paste").getByRole("combobox").first().waitFor();
      },
    },
  ];
  return [
    ...siblings,
    ...(hasReportPrint ? [reportPrint] : []),
    {
      name:"Export a PCB from the File menu",
      async open() {
        await select("pcb");
        const file = page.locator('.work-menu[data-menu="file"]');
        await file.locator(":scope > summary").click();
        await file.getByRole("menuitem", {name:"Export", exact:true}).click();
        await file.getByRole("menuitem", {name:"PDF…", exact:true}).click();
        const target = dialog(/^Export PDF · /);
        await target.getByRole("combobox", {name:"Paper", exact:true}).waitFor();
        await target.getByRole("radio", {name:"Current document", exact:true}).click();
        const documents = target.getByRole("group", {name:"Documents", exact:true});
        assert.equal(await documents.getByRole("checkbox", {checked:true}).count(), 1);
        assert.ok(await documents.getByRole("checkbox", {name:/ \(board\)$/}).isChecked(), "Current document includes the PCB.");
        await target.getByRole("img", {name:/^Sensor board — /}).first().waitFor();
        assert.equal(await target.locator('.ui-split-foot [data-variant="primary"]').textContent(), "Export PDF…");
      },
    },
    {
      name:"PCB Find Similar with a selected track",
      async open() {
        const target = await openFor("pcb", "track", "find-similar", "Find similar objects");
        await target.locator("select").first().waitFor();
      },
    },
    {
      name:"Schematic Find Similar with a selected component",
      async open() {
        const target = await openFor("schematic", "part", "find-similar", "Find similar objects");
        await target.locator("select").first().waitFor();
      },
    },
    {
      name:"Via stack in full stack mode",
      async open() {
        const target = await openFor("pcb", "via", "viaStack", /^Via stack · /);
        await target.getByRole("radio", {name:"Full stack", exact:true}).click();
        await target.locator(".vs-table input").first().waitFor();
        await assertMeasures(target);
      },
    },
    {
      name:"Via Templates reached from a selected via",
      async open() {
        const target = await openFor("pcb", "via", "viaStack", /^Via stack · /);
        await button(target, "Via templates…").click();
        // A template of the board's own with the longest name and stage badge, and the pad table open.
        const library = dialog(/via templates/i);
        await library.getByRole("treeitem", {name:/filled\+capped/}).click();
        await button(library, "Duplicate to edit").click();
        await library.getByRole("radio", {name:"Full stack", exact:true}).click();
        await library.locator(".vs-table input").first().waitFor();
      },
    },
    {
      name:"Board Shape dimension controls",
      async open() {
        await select("pcb");
        await run("board-shape");
        const target = page.locator('[data-tool-surface="board-shape"]');
        await target.waitFor();
        await target.getByRole("tab", {name:"Dimensions and corners", exact:true}).click();
        await target.getByRole("textbox",{name:"Width (mm)",exact:true}).waitFor();
        await assertMeasures(target);
      },
    },
    {
      name:"Board perimeter text editor",
      async open() {
        await select("pcb");
        const inspector = await showInspector();
        const settings = inspector.locator("summary", {hasText:/^Document settings$/});
        const open = await settings.evaluate(node => node.closest("details").open);
        if (!open) await settings.click();
        await inspector.getByRole("button", {name:"Edit perimeter", exact:true}).click();
        await dialog("Board perimeter").getByRole("textbox").waitFor();
      },
    },
    {
      name:"Symbol editor pin table for a placed component",
      async open() {
        const target = await openFor("schematic", "part", "edit-symbol", /^Symbol editor/);
        // The Symbol Editor's inspector views are a tab strip (role tab).
        await target.getByRole("tab", {name:"Pins", exact:true}).click();
        await target.locator(".ed-pin-table input").first().waitFor();
        await assertLauncher(target);
      },
    },
    {
      name:"Footprint editor for a placed component",
      async open() {
        const target = await openFor("pcb", "part", "edit-footprint", /^Footprint editor/);
        await target.locator(".ed-props input").first().waitFor();
        await assertMeasures(target);
        await assertLauncher(target);
      },
    },
    {
      name:"IPC footprint wizard package family choices",
      async open() {
        const target = await openFor("pcb", null, "footprint-wizard", "IPC footprint wizard");
        const family = target.getByRole("combobox", {name:"Package family", exact:true});
        // The preset with the widest dimensions, so the tolerance fields show whether they have room for them.
        await family.fill("PLCC-52");
        await target.getByRole("option", {name:/^PLCC-52/}).click();
        await family.press("ArrowDown");
        await target.getByRole("option").first().waitFor();
        await assertMeasures(target);
        await assertLauncher(target);
        // Min, nom and max share the value column in three equal fields that end where the other rows' fields end.
        const rows = await target.locator(".ui-prop-row:has(> .fw-tol .ui-field-measure):visible").evaluateAll(rows => rows.map(row => {
          const boxes = [...row.querySelectorAll(".ui-field-measure")].map(box => box.getBoundingClientRect());
          return {widths:boxes.map(box => box.width), end:boxes.at(-1).right, field:row.closest(".ui-section").querySelector(".ui-prop-row > select").getBoundingClientRect().right};
        }));
        assert.ok(rows.length > 3, "the IPC dimensions have toleranced rows");
        for (const row of rows) {
          assert.ok(Math.max(...row.widths) - Math.min(...row.widths) < 1, "min, nom and max are one width");
          assert.ok(Math.abs(row.end - row.field) < 0.5, "the max field ends on the value column's end");
        }
      },
    },
    {
      name:"Nested Batch footprints",
      async open() {
        const target = await openFor("pcb", null, "footprint-wizard", "IPC footprint wizard");
        await button(target, "Batch…").click();
        await dialog("Batch footprints").getByRole("textbox", {name:"Footprint specs (CSV)"}).waitFor();
      },
    },
    {
      name:"Paste Array with a copied PCB track",
      async open() {
        await select("pcb", "track");
        await run("copy");
        await run("paste-array");
        await dialog("Paste array").getByRole("textbox").first().waitFor();
      },
    },
    {
      name:"Align two placed components",
      async open() {
        await select("pcb");
        await page.evaluate(() => {
          const parts = WaffleNavHost.doc().items.filter(item => item.kind === "part").slice(0,2);
          if (parts.length !== 2) throw Error("Align objects needs two placed PCB parts.");
          WaffleNavHost.select(parts.map(part => part.id));
          WaffleNavHost.act("align-dialog");
        });
        await dialog("Align objects").getByRole("textbox", {name:/Horizontal spacing/}).waitFor();
      },
    },
    {
      name:"Replace a schematic component with a pin-compatible library part",
      async open() {
        await select("schematic", "part");
        await page.evaluate(async () => {
          const swap = await WaffleLazy.need("WaffleSwap"), host = WaffleNavHost, id = host.selection()[0];
          const part = host.doc().items.find(item => item.id === id);
          if (!swap.libraryCandidates(host.doc(),host.defs(),id).length) {
            const replacement = structuredClone(host.defs().get(part.def));
            replacement.id = Waffle.id(); replacement.name = "Compatible demo library part";
            host.edit(() => host.project().library.push(replacement), "Add a compatible library part");
          }
          host.select([id]);
          host.act("swap-library");
        });
        await dialog(/^Replace [^ ]+$/).getByRole("option").first().waitFor();
      },
    },
    {
      name:"Waive a measured PCB width violation",
      async open() {
        await select("pcb");
        await page.evaluate(async () => {
          const [rules, waiver] = await WaffleLazy.need(["WaffleRules", "WaffleDRCWaivers"]), host = WaffleNavHost;
          const doc = host.doc(), id = Waffle.id();
          host.edit(() => doc.items.push({id,kind:"track",layer:"Top",net:"QA WIDTH",width:.025,points:[[4,2],[8,2]]}), "Add narrow test trace");
          const result = rules.drc(doc, host.defs(), rules.effective(doc,host.project()), {types:["width"],limit:100});
          const violation = result.violations.find(item => (item.id === id || item.otherId === id) && waiver.canWaive(item));
          if (!violation) throw Error("The DRC fixture did not produce a waivable violation.");
          waiver.waiveDialog(host, violation);
        });
        await dialog("Waive violation").getByRole("textbox", {name:"Note"}).waitFor();
      },
    },
    {
      name:"Waive a measured schematic rule problem",
      async open() {
        await select("schematic", "part");
        await page.evaluate(async () => {
          const [inspector, , erc] = await WaffleLazy.need(["WaffleDRCInspector", "WaffleChecks", "WaffleERC"]), host = WaffleNavHost;
          const doc = host.doc(), part = doc.items.find(item => host.selection().includes(item.id) && item.kind === "part");
          const duplicate = {...structuredClone(part),id:Waffle.id(),link:Waffle.id(),x:part.x+2*doc.grid,y:part.y+2*doc.grid};
          host.edit(() => doc.items.push(duplicate), "Add repeated reference for a schematic check");
          const result = await erc.runAsync(host.project());
          const problems = result.messages.filter(item => item.documentId === doc.id).map(item => WaffleERCFindings.fromERC(item));
          const problem = problems.find(item => item?.objects?.includes(duplicate.id)) || problems.find(item => item?.objects?.length);
          if (!problem) throw Error("The ERC fixture did not produce a named schematic problem.");
          inspector.open(host,problem);
        });
        await page.getByRole("button", {name:"Waive…", exact:true}).filter({visible:true}).first().click();
        await dialog("Waive problem").getByRole("textbox", {name:"Note"}).waitFor();
      },
    },
    {
      // Apply calculation to a part: the calculation editor moved to the builder, so this form has its own site.
      name:"Apply a calculation to a resistor's value",
      async open() {
        await select("schematic");
        await page.evaluate(() => {
          const host = WaffleNavHost, part = host.doc().items.find(item => item.kind === "part" && /^R\d/.test(item.ref || ""));
          if (!part) throw Error("The fixture needs a resistor on its schematic.");
          host.select([part.id], part.id);
        });
        await page.locator('.work-menu[data-menu="view"] > summary').click();
        await page.locator('.work-menu[data-menu="view"] [data-action="search"]').click();
        const input = page.locator("dialog[open] [role=combobox]").first();
        await input.fill("3.3V/10mA");
        await page.getByRole("option", {name:/330/}).first().waitFor();
        await input.press("Shift+Enter");
        await dialog(/^Apply calculation to R\d/).getByRole("button", {name:"Apply value", exact:true}).waitFor();
      },
    },
    {
      name:"Simulate while extensions are paused",
      async open() {
        await select("schematic");
        await page.evaluate(async () => {
          const extensions = await WaffleLazy.need("WaffleExtensions");
          await WaffleLazy.need("WaffleSimMenu");
          extensions.setSafeMode(true);
          WaffleNavHost.act("simulate");
        });
        await dialog("Resume extensions to simulate?").getByRole("button", {name:"Resume extensions", exact:true}).waitFor();
      },
    },
    {
      name:"What’s new with live keyboard hints",
      async open() {
        await page.evaluate(async () => {
          await WaffleLazy.need("WaffleWhatsNew");
          WaffleNavHost.act("whats-new");
        });
        await dialog("What’s new").getByRole("button", {name:"Close", exact:true}).waitFor();
      },
    },
    {
      name:"Welcome page",
      async open() {
        await page.evaluate(async () => (await WaffleLazy.need("WaffleStartPage")).open());
        await page.locator("dialog.sp-dialog[open]").getByRole("button",{name:"All templates…",exact:true}).waitFor();
      },
    },
    {
      name:"Getting started guide from the Welcome page",
      async open() {
        await page.evaluate(async () => {
          const start = await WaffleLazy.need("WaffleStartPage");
          start.open();
        });
        const start = page.locator("dialog.sp-dialog[open]");
        await button(start,"Getting started").click();
        await dialog("Getting started").getByRole("heading",{name:"Welcome and recent projects",exact:true}).waitFor();
      },
    },
    {
      name:"Appearance preferences",
      async open() {
        await page.evaluate(() => WaffleNavHost.act("theme-preferences"));
        await page.locator("dialog.prf-dialog[open]").getByRole("radiogroup", {name:"Colour theme", exact:true}).waitFor();
      },
    },
    {
      name:"Single Altium manifest asks for its project folder",
      async open() {
        const name = "PCB-PiDP11IOExpander.PrjPcb";
        const data = (await fs.readFile(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name))).toString("base64");
        await page.evaluate(async ({name,data}) => {
          const translator = await WaffleLazy.need("WaffleTranslatorClient");
          const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
          globalThis.geometryAltiumOpening = translator.projectFiles([new File([bytes],name)]);
        }, {name,data});
        await dialog("Open Altium project").getByRole("button", {name:/^Choose (folder|documents)…$/}).waitFor();
      },
    },
    {
      name:"Single native manifest asks for its containing folder",
      async open() {
        const files = await memberBytes(workshop);
        const file = files.find(file => file.name === manifest);
        assert.ok(file, "The actual Workshop fixture has a manifest.");
        await page.evaluate(async ({name,data}) => {
          await globalThis.geometryAltiumOpening;
          const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
          globalThis.geometryManifestOpening = WaffleNavHost.openFiles([new File([bytes], name)]);
        }, file);
        await dialog("Open project folder").getByRole("button", {name:"Choose folder…", exact:true}).waitFor();
      },
    },
    {
      name:"Native project ZIP selection",
      async open() {
        const files = await memberBytes(workshop);
        await page.evaluate(async files => {
          await globalThis.geometryManifestOpening;
          const zip = await WaffleLazy.need("WaffleZip");
          const bytes = zip.create(["Workshop/", "Workshop copy/"].flatMap(folder => files.map(file => ({
            name:folder + file.name, data:Uint8Array.from(atob(file.data), char => char.charCodeAt(0)),
          }))));
          globalThis.geometryZipResult = null;
          WaffleNavHost.openFiles([new File([bytes], "Workshop.zip")]).then(result => {
            globalThis.geometryZipResult = {result};
          }, error => { globalThis.geometryZipResult = {error:error.message}; });
        }, files);
        const picker = dialog("Open project ZIP");
        await picker.getByRole("combobox").getByRole("option", {name:`Workshop/${manifest}`}).waitFor({state:"attached"});
      },
      async finish() {
        const picker = dialog("Open project ZIP");
        await button(picker,"Cancel").click();
        await picker.waitFor({state:"hidden"});
        await page.waitForFunction(() => globalThis.geometryZipResult !== null, null, {timeout:5000});
        assert.deepEqual(await page.evaluate(() => globalThis.geometryZipResult), {result:false}, "Cancel settles the archive chooser.");
      },
    },
    {
      name:"Assembly drawing view from the saved Workshop fixture",
      async open() {
        const files = await memberBytes(workshop);
        await page.evaluate(async ({name, files}) => {
          const browser = await WaffleLazy.need("WaffleBrowserProject");
          const host = WaffleNavHost;
          await host.replaceProject(structuredClone(globalThis.geometryDemoProject), {force:true, dirty:false});
          const members = new Map(files.map(file => [file.name, Uint8Array.from(atob(file.data), char => char.charCodeAt(0))]));
          const folder = browser.create(name, members);
          globalThis.geometryWorkshopOpen = null;
          host.openFiles([{name, folderProject:folder}]).then(result => {
            globalThis.geometryWorkshopOpen = {result};
          }, error => { globalThis.geometryWorkshopOpen = {error:error.message}; });
        }, {name:manifest, files});
        await page.waitForFunction(() => globalThis.geometryWorkshopOpen !== null, null, {timeout:5000});
        assert.deepEqual(await page.evaluate(() => globalThis.geometryWorkshopOpen), {result:true},
          "The Workshop native folder opens through the ordinary project intake.");
        const target = await openFor("drawing", null, "drawing-view", "Add drawing view");
        await target.getByRole("combobox", {name:"View", exact:true}).selectOption("assembly");
        await target.getByRole("combobox", {name:"Side", exact:true}).waitFor();
      },
    },
    {
      name:"Report print dialog from the Bill of Materials",
      async open() {
        const bom = await openFor("schematic", null, "bom", /^Bill of materials/);
        await button(bom, "Print…").click();
        await dialog(/^Print · /).locator(".ui-thumbs").waitFor({state:"attached"});
      },
    },
    {
      name:"Input diagnostics from Help",
      async open() {
        const target = await openFor("pcb", null, "input-diagnostics", "Input diagnostics");
        await target.getByRole("log", {name:"Input events", exact:true}).waitFor();
      },
    },
    {
      name:"Title block editor for a drawing",
      async open() {
        await demo();
        await select("drawing");
        await runLoaded("drawing-title-block");
        const target = dialog("Title block editor");
        await target.getByRole("combobox", {name:"Title block style", exact:true}).waitFor();
        for (let rows = 0; rows < 2; rows++) await button(target, "Add field").click();
      },
    },
    {
      name:"Sheet templates and title block for a schematic sheet",
      async open() {
        await demo();
        await select("schematic");
        await runLoaded("sch-sheet-template");
        await dialog("Sheet templates and title blocks").getByRole("combobox", {name:"Sheet template", exact:true}).waitFor();
      },
    },
    {
      name:"Pick-and-place centroids and rotation offsets from Fabrication outputs",
      async open() {
        await demo();
        await select("pcb");
        await runLoaded("fab");
        const outputs = dialog(/^Fabrication outputs · /);
        await outputs.getByRole("tab", {name:"Assembly", exact:true}).click();
        await button(outputs, "Overrides and preview…").click();
        const target = dialog("Pick-and-place centroids and rotation offsets");
        await target.getByRole("combobox").first().waitFor();
        for (let rows = 0; rows < 2; rows++) await button(target, "Add rule").click();
      },
    },
    {
      name:"Import a vendor SPICE model from a placed component's Properties",
      async open() {
        await demo();
        await select("schematic", "part");
        const inspector = await showInspector();
        await inspector.getByRole("button", {name:"Import SPICE model…", exact:true}).click();
        await dialog("Import vendor SPICE model").getByRole("button").first().waitFor();
      },
    },
    {
      name:"Synchronize the entries of a sheet symbol with its child sheet",
      async open() {
        await page.evaluate(async () => {
          await WaffleLazy.need("WaffleSchObjects");
          const host = WaffleNavHost, project = structuredClone(globalThis.geometryDemoProject);
          const parent = project.documents.find(doc => doc.kind === "schematic"), child = Waffle.sheet("schematic", "Child sheet");
          const symbol = WaffleSchObjects.make("sheetsymbol", [20.32, 81.28], {w:20.32, h:10.16, name:"U_CHILD", sheet:child.id,
            entries:[{id:Waffle.id(), name:"IN", side:"left", offset:5.08, io:"input"}]});
          child.items.push(WaffleSchObjects.make("port", [0, 0], {text:"IN", io:"input"}), WaffleSchObjects.make("port", [0, 10.16], {text:"OUT", io:"output"}));
          parent.items.push(symbol);
          project.documents.push(child);
          await host.replaceProject(project, {force:true, dirty:false});
          await host.selectDocument(parent.id);
          host.select([symbol.id], symbol.id);
        });
        await runLoaded("sch-sync-entries");
        await dialog("Synchronise sheet entries and ports").getByRole("combobox").first().waitFor();
      },
    },
    {
      name:"Clear all learned adaptive data from Preferences",
      async open() {
        await page.evaluate(async () => {
          await WaffleLazy.need(["WafflePrefs", "WaffleAdaptive"]);
          WafflePrefs.open("adaptive");
        });
        await button(page.locator(".prf-dialog[open]"), "Clear all learned data…").click();
        await button(dialog("Clear all learned data?"), "Clear all learned data").waitFor();
      },
    },
    {
      // The Spacing tab's hand-built per-net section head sits under its own rule line (#528).
      name:"Per-net spacing rules on the Constraint Manager's Spacing tab",
      async open() {
        await select("pcb"); await runLoaded("constraints");
        const manager = page.locator(".ui-tool-surface:has(.cm-tool)");
        await manager.waitFor();
        await manager.getByRole("tab", {name:"Spacing", exact:true}).first().click();
        await manager.locator(".cm-spacing-sec .ui-section-title").waitFor();
      },
    },
    // The dialog builder's frames, which no command opens yet (WaffleShell.dialog: size, frame, badges, tabs, toolbar).
    ...[["plain frame with a badge, captions at 120 px and both footer groups", "plain", "Release · Sensor board"],
      ["banded frame with tabs, a toolbar and a fixed height", "banded", "Layer stack manager · Sensor board"],
      ["banded frame holding a split workspace", "split", "Via fencing"],
      ["small dialog with a long status line", "small", "Re-annotate"]].map(([what, shape, title]) => ({
      name:"Dialog builder: " + what,
      async open() {
        await page.evaluate(builderShape, shape);
        await dialog(title).waitFor();
      },
    })),
    // The popover frame (K.popover), which no feature builds yet: its head, a flush list and the footer groups.
    {
      name:"Popover frame with a list and a commit",
      async open() {
        await page.evaluate(async () => {
          const K = await WaffleLazy.need("WaffleUIKit");
          const pop = K.popover({title:"Snap targets", status:"2 targets", onClose:() => pop.remove(),
            body:[K.list([K.row({title:"Grid", meta:"0.1 mm"}), K.row({title:"Pads"})], {label:"Targets"})],
            actions:[K.button("Apply", {variant:"primary"})]});
          pop.style.cssText = "position:fixed;inset:var(--window-safe-top) var(--s-16) auto auto;z-index:var(--z-popover)";
          document.body.append(pop);
        });
        await dialog("Snap targets").waitFor();
      },
      finish:() => page.evaluate(() => document.querySelector(".ui-popover:has(> .ui-popover-head)")?.remove()),
    },
    // The library's manager composition, which features migrate onto: a side list under its heading (K.section with +),
    // a second side section with a note, and a main pane with its bar, a detail pane and a list. Library specimens
    // must be in this suite's reach, so a layout rule fails here before it fails every dialog built on it.
    {
      name:"Manager frame with a side list",
      async open() {
        await page.evaluate(async () => {
          const K = await WaffleLazy.need("WaffleUIKit");
          const sideList = (noun, titles) => { const list = K.list(titles.map(title => K.row({title, meta:"7", actions:[K.iconButton("delete", "Delete " + title, {size:"sm"})]})), {label:noun});
            list.classList.add("ui-manager-side-list"); return list; };
          const side = K.el("div", "ui-manager-side"), main = K.el("div", "ui-manager-main"), bar = K.el("div", "ui-manager-bar"), detail = K.el("div");
          side.append(K.section("Variants", {quiet:true, actions:[K.iconButton("plus", "New variant", {size:"sm"})]}, sideList("Variants", ["Base design", "Low cost"])),
            K.section("Shared", {quiet:true, note:"Variants other boards use."}, sideList("Shared", ["Evaluation kit"])));
          bar.append(K.el("span", null, "Low cost"), K.button("Duplicate", {size:"sm"}));
          // A text field and a stepper in one column: the stepper's end-aligned value is not a misaligned text column.
          detail.append(K.section("Fitted", {}, K.propRow("Parts", "54 of 62"), K.propRow("Name", K.field({value:"Low cost", label:"Name"})),
            K.propRow("Copies", K.stepper({value:"2", min:1, max:9, label:"Copies"}))));
          main.append(bar, detail, K.list([K.row({title:"R12", meta:"Not fitted"})], {label:"Changes"}));
          const split = K.el("div", "ui-split-manager"); split.append(side, main);
          WaffleShell.dialog({title:"Manager specimen", size:"large", frame:"banded", body:[split], actions:[{label:"Close", role:"dismiss"}]});
        });
        await dialog("Manager specimen").waitFor();
      },
    },
  ];
}

// Opens one of the builder's shapes; runs in the page.
async function builderShape(shape) {
  const K = await WaffleLazy.need("WaffleUIKit");
  const row = (caption, value, unit) => K.propRow(caption, K.field({value, unit, type:unit ? "number" : "text", label:caption}));
  const pair = (cancel, primary) => [{label:cancel, role:"dismiss"}, {label:primary, role:"primary"}];
  const split = () => {
    const workspace = K.el("div", "ui-split-workspace"), rail = K.el("div", "ui-workspace-controls"), stage = K.el("div", "ui-workspace-stage");
    rail.append(row("Pitch", "1.0", "mm"), row("Offset", "0.5", "mm"));
    stage.append(K.el("div", "ui-cad-well"));
    workspace.append(rail, stage);
    return workspace;
  };
  WaffleShell.dialog({
    plain:() => ({title:"Release · Sensor board", badges:[["Ready", "success"]], labelWidth:120, status:"12 files",
      body:[K.el("p", null, "The release is ready to export."), row("Revision", "B"), row("Board thickness", "1.6", "mm")],
      actions:[{label:"Export CSV…", role:"utility"}, ...pair("Cancel", "Release")]}),
    banded:() => ({title:"Layer stack manager · Sensor board", size:"large", height:480, labelWidth:96, badges:[["Modified", "warning"]],
      meta:"6 layers", headActions:[K.button("Import…", {variant:"quiet"})], tabs:{items:[["layers", "Layers", 6], ["vias", "Vias"]]},
      toolbar:[K.button("Add", {variant:"quiet"}), "|", K.button("Delete", {variant:"quiet"}), "->", K.search({label:"Filter layers"})],
      body:[K.section("Top", {quiet:true}), row("Name", "Top"), row("Thickness", "0.035", "mm")], status:"1.6 mm", actions:pair("Cancel", "Save")}),
    split:() => ({title:"Via fencing", size:"large", height:420, body:[split()], actions:pair("Cancel", "Place 37 vias")}),
    small:() => ({title:"Re-annotate", size:"small", body:[row("Start at", "1")],
      status:"Checked 1,284 nets on 14 sheets; 37 designators change and 12 keep their place on the board", actions:pair("Cancel", "Re-annotate 37 parts")}),
  }[shape]());
}

module.exports = {cases};
