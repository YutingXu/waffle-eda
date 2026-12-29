"use strict";

const assert = require("node:assert/strict");

function cases(page) {
  const act = action => page.evaluate(action => { WaffleNavHost.act(action); }, action);
  const dialog = name => page.getByRole("dialog", {name, exact:true});
  const canvas = page.locator("#canvas");
  const onBoard = () => page.evaluate(async () => {
    const h = WaffleNavHost;
    await h.selectDocument(h.documentRefs().find(doc => doc.kind === "pcb").id);
    h.act("select");
    h.select([]);
  });
  const open = async (action, name) => {
    await onBoard();
    await page.evaluate(async action => {
      const scripts = WaffleLazy.forAction(action, "pcb");
      if (scripts) await WaffleLazy.need(scripts);
      WaffleNavHost.act(action);
    }, action);
    const target = dialog(name);
    await target.waitFor();
    return target;
  };
  const fourLayers = async () => {
    await onBoard();
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleStackupUI");
      const h = WaffleNavHost, S = WaffleStackup, list = S.preset("4").layers.map(layer => ({...layer})), copper = list.filter(S.isCopper);
      if (S.copperLayers(h.doc(), h.defs()).length >= 4) return;
      copper[0].source = "Top"; copper.at(-1).source = "Bottom";
      h.edit(() => { S.apply(h.doc(), h.defs(), S.plan(h.doc(), h.defs(), list, {project:h.project(), drillPairs:[]})); }, "Prepare a four-layer board",
        [{doc:h.doc(), items:[], fields:true}]);
    });
  };
  // How far each label's text (its font's ascent to descent) reaches outside the box that clips it.
  const clippedText = (target, selector) => target.locator(selector).evaluateAll(nodes => nodes.map(node => {
    const box = node.getBoundingClientRect(), range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    return {label:node.textContent.trim(), cut:Math.max(0, text.bottom - box.bottom, box.top - text.top)};
  }));
  // How far a scroller's content runs past its inline end, and how far each node's end passes the scroller's.
  const overrun = (target, scroller, selector) => target.locator(scroller).evaluate((box, selector) => {
    const end = box.getBoundingClientRect().right;
    return {scroll:box.scrollWidth - box.clientWidth,
      nodes:[...box.querySelectorAll(selector)].map(node => Math.max(0, node.getBoundingClientRect().right - end))};
  }, selector);
  return [
    {
      name:"Interactive Bus Routing picker with an authored net class",
      async open() {
        await onBoard();
        await page.evaluate(async () => {
          const h = WaffleNavHost, project = h.project(), board = h.doc();
          await WaffleLazy.need("WaffleRules");
          h.edit(() => {
            board.outline = [[-2,-3],[36,-3],[36,15],[-2,15]];
            board.items = ["DATA0","DATA1"].flatMap((net,index) => {
              const y = 2 + 4 * index;
              const pad = x => ({kind:"pad",id:Waffle.id(),number:net,net,x,y,w:.5,h:.5,shape:"rect",layer:"Top"});
              return [{kind:"track",id:Waffle.id(),net,width:.2,layer:"Top",points:[[1,y],[29,y]]},pad(1),pad(29)];
            });
            const rules = WaffleRules.create();
            rules.netClasses = {"Timing data":["DATA0","DATA1"]};
            WaffleRules.store(board,project,rules);
          }, "Prepare a two-net timing coupon");
          h.view().fit(board,h.defs(),"board");
          h.redraw();
          h.act("route-bus");
        });
        const target = dialog("Interactive bus routing");
        await target.getByRole("combobox",{name:"Group",exact:true}).selectOption("class:Timing data");
        assert.equal(await target.getByRole("listbox",{name:"Member order",exact:true}).locator(".ui-row").count(),2);
        assert.ok(await target.getByRole("button",{name:"Start",exact:true}).isEnabled());
      },
    },
    {
      name:"Length tuning properties for an active trace meander",
      async open() {
        await onBoard();
        await act("length-tune");
        await page.waitForFunction(() => WaffleNavHost.tool() === "length-tune");
        const point = await page.evaluate(() => {
          const h = WaffleNavHost, box = h.canvas().getBoundingClientRect();
          const [x,y] = h.view().worldToScreen([5,2]);
          return [box.left+x,box.top+y];
        });
        await page.mouse.click(...point);
        await page.waitForFunction(() => WaffleNavHost.liveTune()?.net === "DATA0");
        await canvas.focus();
        await page.keyboard.press("Tab");
        await dialog("Length tuning properties").getByRole("combobox",{name:"Pattern",exact:true}).waitFor();
      },
    },
    {
      name:"PCB pad placement properties",
      async open() {
        await onBoard();
        await act("pcb-pad");
        await page.waitForFunction(() => WaffleNavHost.tool() === "pcb-draw");
        await canvas.focus();
        await page.keyboard.press("Tab");
        await dialog("Place pad properties").getByRole("combobox",{name:"Shape",exact:true}).waitFor();
      },
    },
    {
      name:"Polygon Pour properties for the board outline",
      async open() {
        await onBoard();
        await act("pcb-polygon");
        await page.locator("#inspector").getByRole("button",{name:"Pour the board outline…",exact:true}).click();
        await dialog("Polygon pour").getByRole("combobox",{name:"Net",exact:true}).selectOption("DATA0");
        await dialog("Polygon pour").getByRole("radio",{name:"Hatched",exact:true}).click();
      },
    },
    {
      name:"Modeless Coordinate Entry from the Allegro routing shortcut",
      async open() {
        await onBoard();
        await page.evaluate(async () => {
          await WaffleLazy.need("WaffleKeymapPresets");
          WaffleKeymap.setPreset("allegro");
        });
        await canvas.focus();
        await page.keyboard.press("x");
        const target = page.getByRole("region",{name:/^Coordinate entry/});
        await target.getByRole("textbox",{name:"Command",exact:true}).waitFor();
        assert.equal(await target.evaluate(node => !!node.closest("dialog:modal")),false);
      },
    },
    {
      // Each strategy row takes its description's height: an auto grid row under the list's max-height
      // shared the height out, so a three-line description drew over the next row's title.
      name:"Autorouter strategies and the Net scope",
      async open() {
        const target = await open("autoroute-all", "Autorouter · Sensor board");
        const rows = await target.locator(".ar-strategy").evaluateAll(rows => rows.map(row => {
          const box = row.getBoundingClientRect();
          return {label:row.querySelector(".ui-row-title").textContent, top:box.top, bottom:box.bottom, overflow:row.scrollHeight - row.clientHeight};
        }));
        assert.ok(rows.length > 2);
        for (const [index, row] of rows.entries()) {
          assert.ok(row.overflow <= 0.5, `${row.label}: its text runs ${row.overflow} px past its row`);
          if (index) assert.ok(row.top >= rows[index - 1].bottom - 0.5, `${row.label} overlaps the row above it`);
        }
        await target.getByRole("radio", {name:"Net", exact:true}).click();
        // The rail scrolls above the footer: at the end of its scroll the scope's list clears the foot band.
        const gap = await target.evaluate(dialog => {
          const rail = dialog.querySelector(".ui-workspace-controls");
          rail.scrollTop = rail.scrollHeight;
          return dialog.querySelector(".ui-split-foot").getBoundingClientRect().top - rail.getBoundingClientRect().bottom;
        });
        assert.ok(gap >= -0.5, `The rail runs ${-gap} px under the foot band`);
      },
    },
    {
      // A single-ended profile's table shows every column at the dialog's 880 px without a sideways scroll.
      name:"Layer stack manager Impedance tab with a profile",
      async open() {
        const target = await open("stackup", "Layer stack manager · Sensor board");
        await target.getByRole("tab", {name:"Impedance", exact:true}).click();
        await target.getByRole("button", {name:"Add profile", exact:true}).click();
        const table = target.getByRole("table", {name:"Profile values per layer", exact:true});
        await table.getByText(/Ω$/).first().waitFor();
        const {scroll, nodes} = await overrun(target, ".ui-dialog-body", "th, .stk-imp-values");
        assert.ok(scroll <= 0.5, `The Impedance tab scrolls ${scroll} px sideways`);
        assert.ok(nodes.length > 5 && nodes.every(right => right <= 0.5), `A column or the values run past the body: ${nodes}`);
        const own = await table.evaluate(node => node.scrollWidth - node.clientWidth);
        assert.ok(own <= 0.5, `The profile table scrolls ${own} px sideways`);
      },
    },
    {
      // A library button trims its label to cap height; a label cut with an ellipsis keeps its descenders in its box.
      name:"Layer sets names keep their descenders",
      async open() {
        const target = await open("layer-sets", "Layer sets");
        const labels = await clippedText(target, ".ui-row-title");
        assert.ok(labels.length);
        for (const {label, cut} of labels) assert.ok(cut <= 0.5, `${label} is cut by ${cut} px`);
      },
    },
    {
      name:"Compare picker labels keep their descenders",
      async open() {
        const target = await open("diff-compare-with", "Compare Sensor board");
        const labels = await clippedText(target, ".gp-slot,.gp-side .ui-row-title,.gp-side .ui-row-detail");
        assert.ok(labels.some(item => item.label === "Working design"));
        for (const {label, cut} of labels) assert.ok(cut <= 0.5, `${label} is cut by ${cut} px`);
      },
    },
    {
      // The summary follows the tab: a matrix tab has no rows to count, and kept the last row tab's count.
      name:"Constraint manager summary on the DFA matrix",
      async open() {
        // A bottom-dock tool: its summary is the tool footer's first status line.
        await open("constraints", null).catch(() => {});
        const target = page.locator(".ui-tool-surface:has(.cm-tool)");
        await target.waitFor();
        const summary = target.locator(".ui-tool-foot .ui-status-line:not(.cm-status) .ui-status-text");
        await target.getByRole("tab", {name:"Creepage", exact:true}).click();
        await page.waitForFunction(node => /· Creepage: /.test(node.textContent), await summary.elementHandle());
        for (const tab of ["DFA", "Spacing"]) {
          await target.getByRole("tab", {name:tab, exact:true}).click();
          assert.match(await summary.textContent(), new RegExp(`^Sensor board · ${tab} · (?:default|project) rules$`));
        }
      },
    },
    {
      name:"Annotate's sheet table fits its column",
      async open() {
        const target = await open("annotate", "Annotate schematics");
        const {scroll, nodes} = await overrun(target, ".ui-workspace-controls", ".ann-sheets th, .ann-suffix");
        assert.ok(scroll <= 0.5, `The sheets table runs ${scroll} px past the rail`);
        assert.ok(nodes.every(right => right <= 0.5), `A column runs past the table's edge: ${nodes}`);
      },
    },
    {
      // The change list with work in it: the tool of a project in sync has no rows to measure.
      name:"Update PCB from schematics with changes to make",
      async open() {
        await onBoard();
        await page.evaluate(() => {
          const h = WaffleNavHost, sheet = h.project().documents.find(doc => doc.kind === "schematic"), parts = sheet.items.filter(item => item.kind === "part");
          h.edit(() => { parts[0].value += " A"; parts[1].ref = "X9"; h.doc().items = h.doc().items.filter(item => item.link !== parts[2].link); });
          h.act("eco");
        });
        const target = page.locator("[data-tool-surface=eco]");
        await target.locator(".eco-row").first().waitFor();
        await target.getByRole("button", {name:"Validate changes", exact:true}).click();
        await target.locator(".eco-diff").waitFor();
        const {scroll} = await overrun(target, ".eco-table-wrap", ".eco-row");
        assert.ok(scroll <= 0.5, `The change list scrolls ${scroll} px sideways`);
      },
      finish:() => page.evaluate(() => WaffleNavHost.replaceProject(structuredClone(globalThis.geometryDemoProject), {force:true, dirty:false})),
    },
    {
      name:"Fab profiles change, comparison and limit tables fit the detail",
      async open() {
        const target = await open("fab-preset", /^Fab profiles · /);
        const {scroll, nodes} = await overrun(target, ".ui-manager-detail", ".ui-table");
        assert.ok(scroll <= 0.5, `The detail scrolls ${scroll} px sideways`);
        assert.ok(nodes.length && nodes.every(right => right <= 0.5), `A table runs past the dialog's padding: ${nodes}`);
      },
    },
    {
      // The empty stage shows its field, not the board colour, behind the empty state's ink.
      name:"Logo creator before an image is loaded",
      async open() {
        const target = await open("logo", "Logo creator");
        // The stage paints on the frame after the dialog opens.
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const lines = await target.evaluate(dialog => {
          // rgb() channels are 0–255; color(srgb …) channels (a colour-mixed ink) are 0–1.
          const rgb = colour => colour.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => colour.startsWith("color(") ? v * 255 : v);
          const luminance = colour => colour.map(v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
            .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
          const canvas = dialog.querySelector(".logo-preview"), stage = dialog.querySelector(".logo-stage");
          const area = canvas.getBoundingClientRect(), scale = canvas.width / area.width;
          return [...dialog.querySelectorAll(".logo-empty > *")].map(line => {
            const box = line.getBoundingClientRect();
            const pixel = canvas.getContext("2d").getImageData(Math.round((box.left - area.left) * scale), Math.round((box.top + box.height / 2 - area.top) * scale), 1, 1).data;
            const behind = pixel[3] ? [...pixel.slice(0, 3)] : rgb(getComputedStyle(stage).backgroundColor);
            const [a, b] = [luminance(rgb(getComputedStyle(line).color)), luminance(behind)].sort((x, y) => y - x);
            return {label:line.textContent, ratio:(a + .05) / (b + .05)};
          });
        });
        assert.equal(lines.length, 2);
        for (const {label, ratio} of lines) assert.ok(ratio >= 4.5, `${label} reads at ${ratio.toFixed(2)}:1`);
      },
    },
    {
      // Four copper layers and new drill pairs: the longest rows of the pair table.
      name:"HDI via setup on a four-layer board",
      async open() {
        await fourLayers();
        const target = await open("hdi-setup", "HDI via setup · Sensor board");
        await target.getByRole("combobox", {name:"Construction", exact:true}).selectOption({label:"1+N+1"});
        assert.ok(await target.locator("tbody .hdi-hint", {hasText:/^(New|Will be defined)$/}).count() > 1, "The build-up adds drill pairs");
      },
    },
    {
      // The first standard template misses the default ring and aspect limits: more than one message.
      name:"Via templates with several messages",
      async open() {
        await fourLayers();
        const target = await open("viaTemplates", "Via templates · Sensor board");
        assert.ok(await target.locator(".ui-notice li").count() > 1, "The template has more than one message");
      },
    },
  ];
}

module.exports = {cases};
