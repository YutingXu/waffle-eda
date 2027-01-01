"use strict";
// Every control of the Keyboard shortcuts dialog, the Rules editor and the Constraint manager is pressed with the keyboard,
// and the keyboard is still on a control after each press: never on the page behind, where a key is a canvas shortcut.
// First WaffleUIKit.keepFocus itself. Run: node tests/editor/browser-keep-focus.cjs
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const show = process.argv.includes("--show");

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), failed = [];
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [];
    page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(8000);
    page.on("filechooser", c => c.setFiles([]).catch(() => {})); page.on("download", d => d.cancel());
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    const test = async (name, run) => { try { await run(); } catch (e) { failed.push(name); console.log("FAIL " + name + ": " + e.message.split("\n").slice(0, 30).join("\n  ")); } };

    await test("keepFocus", async () => {
      await page.evaluate(() => WaffleLazy.need("WaffleUIKit"));
      assert.deepEqual(await page.evaluate(() => {
        const box = document.createElement("div"), out = {}; document.body.append(box);
        const row = (id, ...buttons) => '<div data-key="' + id + '">' + buttons.map(b => b === "in" ? '<input aria-label="Name" value="abcdef">' : "<button" + (b[0] === "-" ? " disabled>" + b.slice(1) : ">" + b) + "</button>").join("") + "</div>";
        const now = () => { const a = document.activeElement; return a === box ? "container" : a === document.body ? "body" : (a.closest("[data-key]")?.dataset.key || "") + ":" + (a.getAttribute("aria-label") || a.textContent); };
        const go = (name, before, pick, after) => { box.removeAttribute("tabindex"); box.innerHTML = before; const from = pick(box); from.focus(); if (from.value) from.setSelectionRange(2, 4);
          const back = WaffleUIKit.keepFocus(box, () => { box.innerHTML = after; return 7; }); out[name] = now() + (back === 7 ? "" : " lost the result"); };
        const nth = n => b => b.querySelectorAll("button,input")[n], AB = row("a", "Up", "Down") + row("b", "Up", "Down");
        go("the same one, moved with its row", AB, nth(2), row("b", "Up", "Down") + row("a", "Up", "Down"));
        go("the next one in the row when it is off now", AB, nth(2), row("b", "-Up", "Down") + row("a", "Up", "Down"));
        go("the one before it at the end of the row", AB, nth(1), row("a", "Up", "-Down") + row("b", "Up", "Down"));
        go("the one now in the place of a row that is gone", AB + row("c", "Up"), nth(2), row("a", "Up", "Down") + row("c", "Up"));
        go("the last one", AB, nth(3), row("a", "Up", "Down"));
        go("the container", AB, nth(0), "Nothing left");
        go("a field", row("a", "in"), nth(0), row("a", "in")); out.selection = [document.activeElement.selectionStart, document.activeElement.selectionEnd];
        box.innerHTML = AB; nth(0)(box).focus(); WaffleUIKit.keepFocus(box, () => { box.innerHTML = AB; nth(3)(box).focus(); }); out["one that the rebuild chose"] = now();
        const other = document.body.appendChild(document.createElement("button")); other.textContent = "Other"; other.focus(); WaffleUIKit.keepFocus(box, () => { box.innerHTML = AB; }); out["a focus elsewhere"] = now();
        other.remove(); box.remove(); return out;
      }), {"the same one, moved with its row": "b:Up", "the next one in the row when it is off now": "b:Down", "the one before it at the end of the row": "a:Up", "the one now in the place of a row that is gone": "c:Up",
        "the last one": "a:Down", "the container": "container", "a field": "a:Name", selection: [2, 4], "one that the rebuild chose": "b:Down", "a focus elsewhere": ":Other"});
    });
    // The timer that ends a press, the click, then the timer that pays what is owed: a busy page puts them in this order.
    await test("a click after its press has ended draws at once", async () => assert.deepEqual(await page.evaluate(async () => {
      const box = document.body.appendChild(document.createElement("div")), drawn = [];
      const draw = () => { box.innerHTML = "<input><button>Remove</button>"; box.lastChild.onclick = () => drawn.push(WaffleUIKit.redraw(box, draw, () => ["one"])); };
      WaffleUIKit.redraw(box, draw, () => ["one"]);
      const press = type => box.lastChild.dispatchEvent(new PointerEvent(type, {bubbles: true}));
      press("pointerdown"); press("pointerup");
      await new Promise(done => setTimeout(() => { box.lastChild.click(); done(); }));
      box.remove(); return drawn;
    }), [true]));

    // The menus are as if they still loaded, until menusLoad() in the page.
    const holdMenus = () => page.evaluate(() => {
      const menus = WaffleContextMenu, lazy = WaffleLazy;
      const loaded = new Promise(done => { globalThis.menusLoad = () => { globalThis.WaffleContextMenu = menus; globalThis.WaffleLazy = lazy; done(menus); }; });
      globalThis.WaffleContextMenu = undefined; globalThis.WaffleLazy = {...lazy, need: names => names === "WaffleContextMenu" ? loaded : lazy.need(names)};
    });
    // A pour that finishes, or an edit of another window, draws a panel again under the menu of one of its buttons.
    await test("a menu stays with its button", async () => {
      await page.evaluate(() => WaffleLazy.need(["WaffleUIKit", "WaffleContextMenu"]));
      for (const how of ["redraw", "keepFocus"]) {
        await page.evaluate(how => {
          const K = WaffleUIKit, box = globalThis.menuBox = document.body.appendChild(document.createElement("div"));
          const draw = () => box.replaceChildren(K.button("Other"), K.menuButton("More", [K.button("One"), K.button("Two")]));
          box.style.cssText = "position:fixed;left:300px;top:300px;z-index:9";
          globalThis.drawMenuBox = () => how === "redraw" ? K.redraw(box, draw, () => [menuBox.subject || "one"]) : K.keepFocus(box, draw); drawMenuBox();
          box.lastChild.focus();
        }, how);
        await page.keyboard.press("ArrowDown");
        const menu = page.getByRole("menu", {name: "More"}); await menu.waitFor();
        const now = () => page.evaluate(() => [WaffleContextMenu.isOpen(), menuBox.lastChild.getAttribute("aria-expanded"), document.activeElement === menuBox.lastChild]);
        await page.evaluate(() => { const old = menuBox.lastChild; drawMenuBox(); if (old === menuBox.lastChild) throw Error("not drawn again"); });
        assert.deepEqual(await now(), [true, "true", false], how); await page.keyboard.press("Escape");
        assert.deepEqual(await now(), [false, "false", true], how + ", after Escape");
        // Another object of the same name is shown: the menu is about the one before, so it closes.
        if (how === "redraw") {
          await page.keyboard.press("ArrowDown"); await menu.waitFor();
          await page.evaluate(() => { menuBox.subject = "two"; drawMenuBox(); }); await page.waitForTimeout(50);
          assert.equal((await now())[0], false, "another subject");
        }
        // Pressed while the menus still load: the button that takes its place opens the menu, unless it is another object's.
        for (const subject of how === "redraw" ? ["two", "three"] : ["two"]) {
          await holdMenus(); await page.evaluate(() => menuBox.lastChild.focus());
          await page.keyboard.press("ArrowDown");
          await page.evaluate(subject => { const old = menuBox.lastChild; menuBox.subject = subject; drawMenuBox(); if (old === menuBox.lastChild) throw Error("not drawn again"); menusLoad(); }, subject);
          await page.waitForTimeout(50);
          assert.deepEqual((await now()).slice(0, 2), subject === "two" ? [true, "true"] : [false, "false"], how + ", pressed before the menus are there: " + subject);
          if (subject === "two") await page.keyboard.press("Escape");
        }
        await page.evaluate(() => menuBox.remove());
      }
      // The press is the button's alone, and never another button's of the same name: a row whose click draws the list again
      // does not get it, and the second button, off while it loads, does not open the first one's menu.
      assert.deepEqual(await page.evaluate(async () => {
        const K = WaffleUIKit, menus = WaffleContextMenu, box = document.body.appendChild(document.createElement("div")), out = [];
        const more = entry => K.menuButton("More", [K.button(entry)]), settled = () => new Promise(done => setTimeout(done, 50));
        let draws = 0;
        const list = () => { draws++; const row = document.createElement("div"); row.onclick = () => K.keepFocus(box, list); row.append(more("In a row")); box.replaceChildren(row); };
        const pair = off => { const second = more("Second"); second.disabled = off; box.replaceChildren(more("First"), second); };
        list(); box.querySelector("button").click(); await settled(); out.push(menus.isOpen(), draws); menus.close();
        pair(false); box.lastChild.click(); K.keepFocus(box, () => pair(true)); await settled(); out.push(menus.isOpen());
        for (const off of [true, false]) {
          pair(false); box.lastChild.click(); box.lastChild.disabled = true; K.keepFocus(box, () => pair(off)); await settled(); out.push(menus.isOpen());
        }
        menus.close(); box.remove();
        return out;
      }), [true, 2, false, false, false], "one press, one button");
    });

    // A button of the frame gives the drawing the keyboard, but for the menu it opens: one that still loads is not open.
    await test("a menu button of the frame pressed twice while its menu loads", async () => {
      await page.evaluate(() => WaffleLazy.need("WaffleContextMenu")); await holdMenus();
      const zoom = page.locator("#zoom-value"); await zoom.click(); await zoom.click();
      await page.evaluate(() => menusLoad()); await page.waitForTimeout(50);
      assert.deepEqual(await page.evaluate(() => [WaffleContextMenu.isOpen(), document.activeElement.localName, document.querySelector("#zoom-value").getAttribute("aria-expanded"), document.querySelector("#zoom-value").hasAttribute("aria-busy")]),
        [false, "canvas", "false", false]);
    });

    const field = () => page.evaluate(() => { const a = document.activeElement; return a.getAttribute("aria-label") || a.localName; });
    // Properties: a value given with Tab builds the panel again a frame later, and the next field keeps the keyboard and what
    // is typed in it meanwhile. The pause before Tab lets the field read its value: it then gives it while the keyboard moves.
    await test("Properties", async () => {
      const lost = [];
      for (const [kind, shape] of [["via", {diameter: .6, drill: .3, layer: "Multi", net: ""}], ["label", {text: "T", size: 1, layer: "Silk", angle: 0}]]) for (const [pause, delay] of [[0, 0], [0, 25], [150, 0]]) {
        await page.evaluate(async ([kind, shape]) => {
          const p = Waffle.project("Tab", []), b = p.documents.find(d => d.kind === "pcb"); b.outline = [[0, 0], [40, 0], [40, 40], [0, 40]]; b.items.push({id: "one", kind, x: 5, y: 5, ...shape});
          await WaffleLazy.need("WaffleNumericFields"); await WaffleNavHost.openProject(p); await WaffleNavHost.selectDocument(b.id); WaffleNavHost.select(["one"]); WaffleNavHost.flushChrome();
        }, [kind, shape]);
        const names = kind === "via" ? ["X (mm)", "Y (mm)", "Net"] : ["Text height (mm)", "Stroke width (mm)", "top left"];
        await page.locator('#inspector input[aria-label="' + names[0] + '"]').click();
        for (const [at, value] of [[1, "7.25"], [2, "3.125"]]) {
          await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.type(value, {delay}); await page.waitForTimeout(pause); await page.keyboard.press("Tab");
          if (pause) { await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))); if (await field() !== names[at]) lost.push(kind + ": after " + names[at - 1] + " the keyboard is on " + await field()); }
        }
        const given = () => { const i = WaffleNavHost.doc().items[0]; return i.kind === "via" ? [i.x, i.y] : [i.size, i.width]; };
        // (A field reads what was typed as an expression and gives it after.)
        await page.waitForFunction("(" + given + ")().join() === '7.25,3.125'").catch(() => {});
        const got = await page.evaluate(given);
        if (got.join() !== "7.25,3.125") lost.push(kind + ": typed 7.25 and 3.125, got " + got.join(" and "));
      }
      assert.deepEqual(lost, []);
    });

    // Only a field that Tab moved on to keeps the keyboard: after Enter, a click or Space the keys are the drawing's, and Undo
    // reaches the design from the field Tab went to, until something is typed there.
    await test("Properties keys", async () => {
      const board = () => page.evaluate(async () => {
        const p = Waffle.project("Keys", []), b = p.documents.find(d => d.kind === "pcb"); b.outline = [[0, 0], [40, 0], [40, 40], [0, 40]]; b.items.push({id: "one", kind: "via", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi", net: ""});
        await WaffleNavHost.openProject(p); await WaffleNavHost.selectDocument(b.id); WaffleNavHost.select(["one"]); WaffleNavHost.flushChrome();
      });
      const x = page.locator('#inspector input[aria-label="X (mm)"]'), locked = page.locator('#inspector input[aria-label="Locked"]'), undo = async () => { await page.keyboard.press("ControlOrMeta+Z"); await page.waitForTimeout(80); };
      const via = () => page.evaluate(() => { const i = WaffleNavHost.doc().items[0]; return i ? [i.x, !!i.locked] : null; }), type = async key => { await x.click(); await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.type("7"); await page.waitForTimeout(120); await page.keyboard.press(key); await page.waitForTimeout(120); };
      const got = {};
      for (const key of ["Enter", "Tab"]) { await board(); await type(key); const on = await field(); await undo(); got[key] = [on, ...await via()]; }
      await page.keyboard.type("6"); await undo(); got["typed after Tab"] = await via();
      await board(); await locked.click(); await page.waitForTimeout(80); await undo(); got["Locked, Undo"] = await via();
      await locked.click(); await locked.click(); await page.waitForTimeout(80); await page.keyboard.press("Delete"); await page.waitForTimeout(80); got["Locked, Delete"] = await via();
      await board(); await page.waitForTimeout(80); await page.evaluate(() => { if (document.querySelector("#selection-filter").closest("[inert]")) [...document.querySelectorAll("#inspector button")].find(b => /Selection filter/.test(b.textContent)).click(); }); await page.waitForTimeout(80); await page.locator("#selection-filter button", {hasText: "Vias"}).focus(); await page.keyboard.press("Space"); await page.waitForTimeout(80); got["filter chip"] = await page.evaluate(() => [document.activeElement.textContent.slice(0, 20), WaffleNavHost.selection().length]);
      await page.evaluate(() => document.querySelector("#inspector [data-selection-kind=all]").click());
      assert.deepEqual(got, {Enter: ["body", 5, false], Tab: ["Y (mm)", 5, false], "typed after Tab": [5, false], "Locked, Undo": [5, false], "Locked, Delete": null, "filter chip": ["Vias", 0]});
    });

    // A board with rules of its own, a net class, two parts that are too close, and a spacing rule for two nets.
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleRulesEditor", "WaffleConstraintsView", "WaffleKeymapEditor", "WaffleDFA", "WaffleERC"].filter(n => WaffleLazy.modules().includes(n)));
      const pad = (number, x) => ({number, x, y: 0, w: .33, h: .5, drill: 0}), chip = {id: "c0402", name: "C_0402", footprint: {name: "C_0402", shapes: [{kind: "path", style: "package", closed: true, points: [[-.5, -.25], [.5, -.25], [.5, .25], [-.5, .25]]}], pads: [pad("1", -.5), pad("2", .5)]}};
      const p = Waffle.project("Focus", [chip]), b = p.documents.find(d => d.kind === "pcb"), part = (id, x) => ({id, kind: "part", def: chip.id, ref: id, x, y: 0, angle: 0, pinNets: {"1": "GND", "2": "SIG_P"}});
      b.outline = [[-10, -10], [10, -10], [10, 10], [-10, 10]]; b.items.push(part("C1", 0), part("C2", 1.15));
      for (const [n, net] of ["GND", "SIG_P", "SIG_N"].entries()) b.items.push({id: "t" + n, kind: "track", net, layer: "Top", width: .2, points: [[-5, 3 + n], [5, 3 + n]]});
      const r = WaffleRules.create(); r.netClasses = {Power: ["GND"]}; r.diffPairs = [{id: "p1", name: "SIG", positive: "SIG_P", negative: "SIG_N"}]; r.list.push(WaffleDFA.defaultRule());
      const own = r.list.find(x => x.type === "clearance"); for (const n of [2, 3]) r.list.push({...structuredClone(own), id: "own" + n, name: "Own clearance " + n, priority: n});
      WaffleRules.store(b, p, r); await WaffleNavHost.openProject(p); await WaffleNavHost.selectDocument(b.id);
    });

    // Presses each control in `root` once. `open` shows the surface again when a press closed or changed it.
    async function press(root, open, most) {
      const list = () => page.evaluate(([root, most]) => {
        const seen = {}, box = document.querySelector(root); if (!box) return [];
        return [...box.querySelectorAll("button,select,input,summary,[role=radio],[role=treeitem]")].filter(n => !n.disabled && n.getClientRects().length).map(n => {
          const kind = n.localName + (n.type ? ":" + n.type : ""), label = (n.getAttribute("aria-label") || n.labels?.[0]?.firstChild?.textContent || n.placeholder || n.textContent).trim(), like = kind + (n.closest("td,th,li,.rules-tree,.ui-list") ? n.closest("td")?.cellIndex + n.className : label);
          seen[like] = (seen[like] || 0) + 1; return {kind, label, use: seen[like] <= most};
        }).map((c, i) => ({...c, i})).filter(c => c.use);
      }, [root, most]);
      await open(); const all = await list(), lost = [];
      assert.ok(all.length > 0, root + " has controls");
      for (const c of all) {
        await open();
        const there = await page.evaluate(([root, c]) => { const n = [...document.querySelector(root).querySelectorAll("button,select,input,summary,[role=radio],[role=treeitem]")].filter(n => !n.disabled && n.getClientRects().length)[c.i]; n?.focus(); return n === document.activeElement; }, [root, c]);
        if (!there) { lost.push("cannot focus " + c.kind + " " + c.label); continue; }
        if (c.kind.startsWith("select")) await page.keyboard.press("ArrowDown");
        else if (/^input:(text|search)?$/.test(c.kind)) { await page.keyboard.press("End"); await page.keyboard.type("1"); await page.keyboard.press("Enter"); }
        else await page.keyboard.press(/checkbox|radio/.test(c.kind) || c.kind === "div" ? "Space" : "Enter");
        // (A dialog holds its buttons while an action runs, a file being picked for one, and gives the focus back after. One
        // that waits for the answer to another dialog has that one in front.)
        await page.waitForFunction(() => ![...document.querySelectorAll("dialog:modal")].at(-1)?.querySelector('[aria-busy="true"]'));
        const at = [];
        for (const ms of [30, 220]) { await page.waitForTimeout(ms); at.push(await page.evaluate(() => { const a = document.activeElement; return a && a !== document.body ? a.localName + " " + (a.getAttribute("aria-label") || a.textContent).trim().slice(0, 40) : null; })); }
        if (show) console.log(root + " | " + c.kind + " " + c.label.slice(0, 50) + " -> " + at.join(" | "));
        if (at.includes(null)) lost.push(c.kind + " " + c.label + ": " + at.map(String).join(", then "));
      }
      assert.deepEqual(lost, []); return all.length;
    }
    const clean = () => page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); document.querySelectorAll("[popover]:popover-open").forEach(p => p.hidePopover()); });

    await test("the Keyboard shortcuts dialog", async () => {
      const n = await press(".keymap-dialog", async () => { await clean(); await page.waitForTimeout(80); await page.evaluate(() => { WaffleKeymap.resetAll(); WaffleKeymap.setPreset("altium"); WaffleKeymap.setBindings("save", [{key: "F9"}, {key: "F8"}]); WaffleKeymap.open({}); }); await page.locator(".keymap-dialog input[type=search]").waitFor(); }, 4);
      console.log("  " + n + " controls of the shortcuts dialog");
    });
    await test("changes in the shortcuts dialog, one after another", async () => {
      await clean(); await page.waitForTimeout(80); await page.evaluate(() => { WaffleKeymap.resetAll(); WaffleKeymap.setPreset("altium"); WaffleKeymap.setBindings("save", [{key: "F9"}, {key: "F8"}]); WaffleKeymap.open({}); });
      const at = () => page.evaluate(() => { const a = document.activeElement; return (a.closest("tr")?.dataset.command || "") + ":" + (a.getAttribute("aria-label") || a.className); }), save = page.locator('.keymap-dialog tr[data-command="save"]');
      await save.locator(".km-add").focus(); await page.keyboard.press("Enter"); await page.keyboard.press("F7"); await page.keyboard.press("Enter"); assert.match(await at(), /^save:Add a key for /);
      await save.locator(".ui-shortcut-edit").first().focus(); await page.keyboard.press("Enter"); await page.keyboard.press("F6"); await page.keyboard.press("Enter"); assert.match(await at(), /^save:Change .*F6/);
      await page.keyboard.press("Enter"); await page.keyboard.press("Escape"); assert.match(await at(), /^save:Change .*F6/);
      await save.locator(".ui-chip-remove").first().focus(); await page.keyboard.press("Enter"); assert.match(await at(), /^save:Remove F8/);
      await save.locator(".km-ctx").first().focus(); await page.keyboard.press("Enter"); await page.keyboard.type("pcb"); await page.keyboard.press("Enter"); await page.waitForTimeout(150); assert.match(await at(), /^save:Edit the context of /);
      await page.keyboard.press("Enter"); await page.keyboard.type(" "); await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("schematic");
      await page.locator('.keymap-dialog tr[data-command="undo"] .km-ctx').first().click(); await page.waitForTimeout(200);
      assert.equal(await page.locator('.keymap-dialog tr[data-command="undo"] .km-when input').count(), 1, "one click goes from a context to the next");
      await page.keyboard.press("Escape"); await save.locator(".km-ctx").first().focus();
      await page.keyboard.press("Enter"); await page.evaluate(() => WaffleKeymap.addBinding("undo", "Ctrl+Alt+7")); await page.waitForTimeout(150);
      await page.keyboard.type(" && !placing"); await page.keyboard.press("Enter"); await page.waitForTimeout(150);
      assert.ok(await page.evaluate(() => WaffleKeymap.bindingsFor("save").some(b => /!placing/.test(b.when))), "a change of the key map leaves a context that is being typed");
      assert.match(await page.locator('.keymap-dialog tr[data-command="undo"]').textContent(), /7/, "and shows when it is done");
    });

    const rules = sel => async () => {
      await clean(); await page.evaluate(async () => { document.querySelector("dialog.rules-editor")?.close(); await new Promise(r => setTimeout(r, 30)); const h = WaffleNavHost, p = h.project(), doc = p.documents.find(d => d.kind === "pcb"); await WaffleRulesEditor.open({project: p, doc, defs: h.defs(), info: h.info, edit: h.edit, exportFile() {}, tab: false}); });
      await page.locator(".rules-node").first().waitFor();
      if (sel) await page.evaluate(sel => [...document.querySelectorAll(".rules-node")].find(n => n.textContent.startsWith(sel)).click(), sel);
    };
    for (const view of ["", "Check selection", "Clearance", "Own clearance 2", "Signals and tags", "Schematic"]) await test("the Rules editor: " + (view || "Design rules"), async () => {
      const n = await press(".rules-editor " + (view ? ".rules-pane" : ".rules-body"), rules(view), 2);
      console.log("  " + n + " controls of the Rules editor, " + (view || "Design rules"));
    });
    await test("a rule keeps the keyboard while its priority changes", async () => {
      await rules("Clearance")(); const at = () => page.evaluate(() => (document.activeElement.closest("tr")?.dataset.key || "") + ":" + document.activeElement.getAttribute("aria-label"));
      await page.locator('.rules-pane tr[data-key="own3"] button', {hasText: "▲"}).focus(); await page.keyboard.press("Enter"); assert.equal(await at(), "own3:Increase priority of Own clearance 3");
      await page.keyboard.press("Enter"); assert.equal(await at(), "own3:Decrease priority of Own clearance 3");
    });

    for (const tab of ["nets", "pairs", "classes", "spacing", "dfa"]) await test("the Constraint manager: " + tab, async () => {
      const n = await press(".cm-tool", async () => {
        await clean(); await page.evaluate(async tab => {
          const h = WaffleNavHost, p = h.project(), doc = p.documents.find(d => d.kind === "pcb"); document.querySelector(".cm-tool")?.close?.(); await new Promise(r => setTimeout(r, 60)); localStorage.removeItem("atrium-constraints-v1");
          WaffleConstraintsView.open({project: p, doc, defs: h.defs(), info: h.info, edit: h.edit, exportFile() {}}); await new Promise(r => setTimeout(r, 60));
          document.querySelector('.cm-tab[data-tab="' + tab + '"]').click(); if (tab !== "spacing" && tab !== "dfa") [...document.querySelectorAll(".cm-tool button")].find(b => b.textContent === (tab === "nets" ? "Columns" : "Templates") && b.getClientRects().length)?.click();
        }, tab);
        await page.waitForTimeout(260);
      }, 2);
      console.log("  " + n + " controls of the Constraint manager, " + tab);
    });
    await test("text half typed in a clearance stays while the board changes", async () => {
      await page.evaluate(() => document.querySelector('.cm-tab[data-tab="spacing"]').click());
      const field = page.locator('.cm-matrix input[aria-label^="Clearance"]').first(); await field.focus(); await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("0.");
      await page.evaluate(() => { const h = WaffleNavHost, b = h.project().documents.find(d => d.kind === "pcb"); h.edit(() => { b.items.find(i => i.id === "t0").width = .25; }); }); await page.waitForTimeout(500);
      await page.keyboard.type("33"); await page.keyboard.press("Enter"); await page.waitForTimeout(400);
      assert.equal(await field.inputValue(), "0.33"); assert.equal(await field.evaluate(n => n === document.activeElement), true);
    });
    assert.deepEqual(errors, [], "no page errors");
    assert.deepEqual(failed, []);
    console.log("PASS the keyboard stays in the shortcuts dialog, the Rules editor and the Constraint manager");
  } finally { await browser.close(); }
})().catch(e => { console.error(e.message); process.exit(1); });
