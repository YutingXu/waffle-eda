"use strict";
// The UI library's own regression test (docs/ui-library.md). Opens the living gallery
// (app/index.html#ui-gallery) in light, dark and touch and checks that
//   1. every component family documented in docs/ui-library.md has a gallery section and vice versa;
//   2. nothing breaks the native-behaviour policies: no pointing-hand or grab cursor on controls,
//      no selectable chrome text, no focus ring after a pointer press, a ring for keyboard focus;
//   3. each specimen's computed face (colours, borders, radius, padding, type, shadow) matches
//      tests/maintenance/ui-gallery-styles.json, so a change to the library's look is deliberate.
// Options: --out DIR writes full screenshots (light, dark, touch); --docs rewrites the per-family
// images in docs/ui-library/; --update rewrites tests/maintenance/ui-gallery-styles.json after a deliberate change.
// Run: node tests/ui/browser-ui-gallery.cjs   (CHROME=/path/to/chrome to choose the browser)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const efficiencyOff = require("../support/efficiency-off.cjs");
const {textReaderSource} = require("../support/field-text-alignment.cjs");

const ROOT = path.resolve(__dirname, "../..");
const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1] || true; };
const STYLES = path.join(__dirname, "../maintenance/ui-gallery-styles.json");
const FACE = ["background-color", "color", "border-top-width", "border-top-style", "border-top-color", "border-top-left-radius", "padding-top", "padding-left",
  "font-size", "font-weight", "min-height", "box-shadow", "opacity", "cursor", "user-select"];
const PROFILES = [
  {name:"light", theme:"light", touch:false, viewport:{width:1280, height:900}},
  {name:"dark", theme:"dark", touch:false, viewport:{width:1280, height:900}},
  {name:"touch", theme:"light", touch:true, viewport:{width:820, height:1000}},
];

function documented() {
  const doc = fs.readFileSync(path.join(ROOT, "docs/ui-library.md"), "utf8");
  return [...doc.matchAll(/<a id="([a-z-]+)"><\/a>/g)].map(m => m[1]);
}

async function open(page, profile) {
  await page.goto(pathToFileURL(path.join(ROOT, "app/index.html")).href + "#ui-gallery");
  await page.locator(".ui-gallery").waitFor();
  await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, profile.theme);
  // The Start page opens on launch; the gallery closes it.
  await page.waitForFunction(() => !document.querySelector("dialog.sp-dialog[open]") && document.querySelector(".ui-gallery-thumbs .ui-thumb"), null, {timeout:8000});
  await page.evaluate(() => document.fonts.ready);
}

async function buttonFace(button) {
  return button.evaluate(async node => {
    await Promise.all(node.getAnimations().map(animation => animation.finished));
    const style = getComputedStyle(node);
    // Composite the translucent fills over the gallery surface before measuring contrast.
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    context.fillStyle = getComputedStyle(node.closest(".ui-gallery-body")).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    context.fillStyle = style.backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return {
      fill: "rgb(" + [r, g, b].join(", ") + ")",
      ink: style.color,
      border: ["Top", "Right", "Bottom", "Left"].map(side => style["border" + side + "Color"]),
      durations: style.transitionDuration.split(", "),
    };
  });
}

async function pressedFace(page, button) {
  await page.mouse.down();
  try {
    return await buttonFace(button);
  } finally {
    await page.mouse.up();
  }
}

async function checkButtonHover(page, theme, failures) {
  const root = page.locator("html");
  // Use a distinct duration to catch a hard-coded value as well as a different token.
  await root.evaluate(node => node.style.setProperty("--motion-instant", "113ms"));
  try {
    for (const name of ["Primary", "Secondary", "Quiet", "Delete", "Pressed"]) {
      await page.mouse.move(4, 4);
      const button = page.locator("#ui-button").getByRole("button", {name, exact:true});
      const rest = await buttonFace(button);
      await button.hover();
      const hover = await buttonFace(button);
      const ratio = await page.evaluate(([a, b]) => WaffleTheme.color.contrast(a, b), [rest.fill, hover.fill]);
      const label = theme + " " + name;
      if ([...rest.durations, ...hover.durations].some(time => time !== "0.113s"))
        failures.push(label + " hover and press must use --motion-instant (" + hover.durations.join(", ") + ")");
      if (hover.border.some((color, side) => color !== rest.border[side]))
        failures.push(label + " border changed on hover");
      if (!(ratio >= 1.12))
        failures.push(label + " hover fill contrast step " + ratio.toFixed(3) + " is below 1.12");
      if (name === "Primary" || name === "Delete" || name === "Pressed") {
        const pressed = await pressedFace(page, button);
        if (pressed.fill === hover.fill || pressed.fill === rest.fill)
          failures.push(label + " needs a distinct pressed fill");
        if (pressed.border.some((color, side) => color !== rest.border[side]))
          failures.push(label + " border changed on press");
        if (pressed.durations.some(time => time !== "0.113s"))
          failures.push(label + " press must use --motion-instant");
        if (await page.evaluate(({fill, ink}) => WaffleTheme.color.contrast(fill, ink) < 4.5, pressed))
          failures.push(label + " pressed label does not meet 4.5:1 contrast");
        if (name === "Pressed" && await page.evaluate(([a, b]) => WaffleTheme.color.contrast(a, b), [rest.fill, pressed.fill]) <= ratio)
          failures.push(label + " press must deepen the selected button's fill");
      }
    }
    for (const name of ["Parts", "Wires", "Disabled"]) {
      await page.mouse.move(4, 4);
      const chip = page.locator("#ui-chip").getByRole("button", {name, exact:true});
      const rest = await buttonFace(chip);
      await chip.hover();
      const hover = await buttonFace(chip);
      const label = theme + " chip " + name;
      if ((hover.fill !== rest.fill) !== (name !== "Disabled"))
        failures.push(label + " hover fill does not match its enabled state");
      if (hover.border.some((color, side) => color !== rest.border[side]))
        failures.push(label + " border changed on hover");
      if (hover.durations.some(time => time !== "0.113s"))
        failures.push(label + " hover must use --motion-instant");
    }
    // The pointer does not take the chosen look from a row.
    for (const state of ["aria-selected=true", "aria-current=page", "aria-pressed=true", "aria-checked=true"]) {
      const row = page.locator("#ui-row .ui-row[data-press]").first(), [name, value] = state.split("=");
      await row.evaluate((node, [name, value]) => node.setAttribute(name, value), [name, value]);
      await page.mouse.move(4, 4);
      const rest = await buttonFace(row);
      await row.hover();
      if ((await buttonFace(row)).fill !== rest.fill) failures.push(theme + " row with " + state + " loses its fill under the pointer");
      await row.evaluate((node, name) => node.removeAttribute(name), name);
    }
  } finally {
    await page.mouse.move(4, 4);
    await root.evaluate(node => node.style.removeProperty("--motion-instant"));
  }
}

async function checkCustomButtonHover(browser, failures) {
  const profile = PROFILES[0];
  const page = await browser.newPage({viewport:profile.viewport, reducedMotion:"reduce"});
  await efficiencyOff(page);
  try {
    await open(page, profile);
    for (const [preset, accent, name] of [["light", "#000000", "Primary"], ["dark", "#ffd900", "Primary"], ["dark", "#ffd900", "Pressed"]]) {
      await page.mouse.move(4, 4);
      await page.evaluate(([preset, accent]) => WaffleTheme.set({preset, accent}, {persist:false}), [preset, accent]);
      const button = page.locator("#ui-button").getByRole("button", {name, exact:true});
      const rest = await buttonFace(button);
      await button.hover();
      const hover = await buttonFace(button);
      const [step, readability] = await page.evaluate(([rest, hover]) => [
        WaffleTheme.color.contrast(rest.fill, hover.fill),
        WaffleTheme.color.contrast(hover.ink, hover.fill)
      ], [rest, hover]);
      const label = preset + " " + accent + " " + name;
      if (step < 1.12) failures.push(label + " hover fill changes by only " + step.toFixed(2) + ":1");
      if (readability < 4.5) failures.push(label + " hover text contrast falls to " + readability.toFixed(2) + ":1");
      const pressed = await pressedFace(page, button);
      if (pressed.fill === hover.fill || pressed.fill === rest.fill)
        failures.push(label + " needs a distinct pressed fill");
      if (await page.evaluate(({fill, ink}) => WaffleTheme.color.contrast(fill, ink) < 4.5, pressed))
        failures.push(label + " pressed label does not meet 4.5:1 contrast");
    }
  } finally {
    await page.close();
  }
}

// Full motion: a pointer change slides the segmented control's raised face by a rounded clip-path from the old
// segment to the new one (shell/ui/kit.js, shell/ui/controls.css), and the checkbox tick and radio dot grow in with
// background-size. Reduced and Efficiency change both at once. The probe runs inside the change's own event,
// after the kit's handler, so it pauses each transition before the kit's end-of-slide timer can fire.
async function checkToggleMotion(browser, failures) {
  const profile = PROFILES[0];
  const page = await browser.newPage({viewport:profile.viewport, reducedMotion:"no-preference", deviceScaleFactor:1});
  await efficiencyOff(page);
  try {
    await open(page, profile);
    await page.evaluate(() => WaffleLazy.need("WaffleMotionUI"));
    await page.evaluate(() => {
      // A computed inset() keeps calc(100% - Npx) for the right edge; % is of the clipped box's width.
      const inset = (css, width) => {
        const match = /^inset\((.*?)(?:\s+round\s+([^()]*))?\)$/.exec(css || "");
        if (!match) return null;
        const words = match[1].match(/calc\([^()]*\)|\S+/g);
        const length = word => [...word.matchAll(/([+-])?\s*(\d*\.?\d+(?:e[+-]?\d+)?)(px|%)/g)]
          .reduce((sum, [, sign, n, unit]) => sum + (sign === "-" ? -1 : 1) * Number(n) * (unit === "%" ? width / 100 : 1), 0);
        const [t, r = t, b = t, l = r] = words.map(length);
        return {t, r, b, l, round:(match[2] || "").trim().split(/\s+/).map(parseFloat)};
      };
      // The segmented thumb: its clip rect (x and width in the track's padding box) paused at 0, 0.3 and the end.
      window.probeSlide = event => {
        const g = event.target.closest?.(".ui-segmented");
        if (!g) return null;
        const box = g.getBoundingClientRect();
        const segments = Object.fromEntries([...g.children].map(n => {
          const r = n.getBoundingClientRect();
          return [n.textContent, {x:r.left - box.left - g.clientLeft, w:r.width}];
        }));
        const clip = () => {
          const css = getComputedStyle(g, "::before").clipPath, value = inset(css, g.clientWidth);
          return value ? {x:value.l, w:g.clientWidth - value.l - value.r, round:value.round} : {css};
        };
        const result = {sliding:g.dataset.sliding ?? null, segments, radius:parseFloat(getComputedStyle(g).getPropertyValue("--r-md"))};
        const slide = g.getAnimations({subtree:true}).find(a => a.effect?.pseudoElement === "::before" && a.transitionProperty === "clip-path");
        if (!slide) return {...result, animated:false, end:clip()};
        const duration = slide.effect.getComputedTiming().duration;
        slide.pause();
        slide.currentTime = 0; const start = clip();
        slide.currentTime = duration * 0.3; const mid = clip();
        slide.finish(); const end = clip();
        return {...result, animated:true, duration, start, mid, end};
      };
      // A checkbox tick or radio dot: background-size at the start, halfway and the end of its grow.
      window.probeGlyph = input => {
        const size = () => getComputedStyle(input).backgroundSize.split(" ").map(parseFloat);
        const grow = input.getAnimations().find(a => a.transitionProperty === "background-size");
        if (!grow) return {animated:false, end:size()};
        const duration = grow.effect.getComputedTiming().duration;
        grow.pause();
        grow.currentTime = 0; const start = size();
        grow.currentTime = duration * 0.5; const mid = size();
        grow.finish(); const end = size();
        return {animated:true, duration, start, mid, end};
      };
      window.probed = [];
      addEventListener("click", event => { const r = window.probeSlide(event); if (r) window.probed.push(r); });
    });

    const group = page.locator("#ui-segmented .ui-segmented").first();
    await group.getByRole("radio", {name:"Split", exact:true}).click();
    const [slide] = await page.evaluate(() => window.probed.splice(0));
    const near = (a, b) => Math.abs(a - b) < 0.05;
    const between = (v, a, b) => v > Math.min(a, b) + 0.1 && v < Math.max(a, b) - 0.1;
    if (!slide?.animated) failures.push("segmented: a pointer change with Full motion slides the thumb (" + JSON.stringify(slide) + ")");
    else {
      const from = slide.segments["2D"], to = slide.segments.Split;
      const progress = key => (slide.mid[key] - from[key]) / (to[key] - from[key]);
      if (!(Math.abs(to.w - from.w) > 2)) failures.push("segmented: the specimen's 2D and Split segments need different widths");
      if (!near(slide.start.x, from.x) || !near(slide.start.w, from.w)) failures.push("segmented: the thumb starts on the old segment " + JSON.stringify({start:slide.start, from}));
      if (!between(slide.mid.x, from.x, to.x) || !between(slide.mid.w, from.w, to.w) || Math.abs(progress("x") - progress("w")) > 0.02)
        failures.push("segmented: mid-slide the clip moves and resizes together between the segments " + JSON.stringify({mid:slide.mid, from, to}));
      if (!near(slide.end.x, to.x) || !near(slide.end.w, to.w)) failures.push("segmented: the thumb ends exactly on the new segment " + JSON.stringify({end:slide.end, to}));
      for (const [name, clip] of [["start", slide.start], ["mid", slide.mid], ["end", slide.end]])
        if (!(slide.radius > 0) || clip.round.some(r => r !== slide.radius)) failures.push("segmented: the " + name + " clip keeps --r-md corners " + JSON.stringify({round:clip.round, radius:slide.radius}));
    }
    await page.waitForFunction(() => !document.querySelector("#ui-segmented .ui-segmented[data-sliding]"));
    await page.evaluate(() => { document.documentElement.dataset.motion = "reduce"; });
    await group.getByRole("radio", {name:"3D", exact:true}).click();
    const [reduced] = await page.evaluate(() => { delete document.documentElement.dataset.motion; return window.probed.splice(0); });
    if (reduced && (reduced.animated || reduced.sliding !== null)) failures.push("segmented: Reduced motion changes at once " + JSON.stringify(reduced));

    for (const [family, name, target] of [["checkbox", "Unchecked", 10], ["radio", "Bottom side", 12]]) {
      const input = page.locator("#ui-" + family).getByRole(family, {name, exact:true});
      const grow = await input.evaluate(node => { node.click(); return window.probeGlyph(node); });
      const label = family + " " + name;
      if (!grow.animated) failures.push(label + ": the glyph grows in with Full motion " + JSON.stringify(grow));
      else {
        if (grow.start.some(v => v !== 0)) failures.push(label + ": the glyph grows from 0 " + JSON.stringify(grow.start));
        if (grow.mid.some(v => !(v > 0.1 && v < target - 0.1))) failures.push(label + ": halfway the glyph is between 0 and " + target + "px " + JSON.stringify(grow.mid));
      }
      if (grow.end.some(v => v !== target)) failures.push(label + ": the glyph ends at " + target + "px " + JSON.stringify(grow.end));
      for (const [attribute, value] of [["data-motion", "reduce"], ["data-efficient", ""]]) {
        const still = await input.evaluate((node, [attribute, value]) => {
          const root = document.documentElement;
          // Back to unchecked, at once, before each run.
          if (node.type === "radio") node.closest("fieldset,[role=radiogroup]").querySelector("input").checked = true;
          else node.checked = false;
          for (const n of document.querySelectorAll(".ui-checkbox,.ui-radio")) n.getAnimations().forEach(a => a.finish());
          root.setAttribute(attribute, value);
          node.click();
          const result = window.probeGlyph(node);
          root.removeAttribute(attribute);
          return result;
        }, [attribute, value]);
        if (still.animated || still.end.some(v => v !== target)) failures.push(label + ": " + attribute + " shows the glyph at once " + JSON.stringify(still));
      }
    }
  } catch (error) { failures.push("toggle motion: " + error.message.split("\n")[0]); }
  finally { await page.close(); }
}

async function checkTintedContrast(page, label, failures) {
  const problems = await page.evaluate(() => {
    const out = [], rootStyle = getComputedStyle(document.documentElement);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const composite = (...layers) => {
      ctx.clearRect(0, 0, 1, 1);
      for (const layer of layers) {
        if (layer == null) continue;
        if (!layer || !CSS.supports("color", layer)) throw new Error("invalid colour layer: " + JSON.stringify(layer));
        ctx.fillStyle = layer;
        ctx.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return "rgb(" + r + ", " + g + ", " + b + ")";
    };
    const surfaceColor = surf => {
      const value = rootStyle.getPropertyValue(surf).trim();
      if (!value || !CSS.supports("color", value)) throw new Error(`missing or invalid surface ${surf}: ${JSON.stringify(value)}`);
      return value;
    };
    // Extract the uniform tint colour from linear-gradient(C, C) on floating notices.
    const gradientTint = bgImage => {
      const m = /linear-gradient\((.*)\)/.exec(bgImage || "");
      if (!m) return null;
      let depth = 0, part = "";
      for (const ch of m[1]) {
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        else if (ch === "," && depth === 0) break;
        part += ch;
      }
      return part.trim() || null;
    };
    const groups = [
      ["badge", "#ui-badge .ui-badge:not([data-outline])", n => "tone=" + (n.dataset.tone || "neutral")],
      ["count", "#ui-badge .ui-count", n => "tone=" + (n.dataset.tone || "neutral") + ("strong" in n.dataset ? " strong" : "")],
      ["avatar", "#ui-avatar .ui-avatar:not([data-state=stale])", n => "hue=" + (n.dataset.hue ?? "neutral") + (n.dataset.state ? " state=" + n.dataset.state : "")],
      ["notice", "#ui-notice .ui-notice", n => "tone=" + (n.dataset.tone || "neutral") + ("floating" in n.dataset ? " floating" : "")],
    ];
    for (const [kind, selector, describe] of groups) {
      const nodes = [...document.querySelectorAll(selector)];
      if (!nodes.length) { out.push(`${kind}: matched 0 elements (${selector})`); continue; }
      for (const node of nodes) {
        const cs = getComputedStyle(node);
        const floating = "floating" in node.dataset;
        const grad = floating ? gradientTint(cs.backgroundImage) : null;
        if (floating && !grad) out.push(`notice[${describe(node)}]: missing linear-gradient tint in backgroundImage (${cs.backgroundImage})`);
        const surfaces = floating ? ["--panel"] : ["--panel", "--chrome", "--panel-head"];
        for (const surf of surfaces) {
          const fill = composite(surfaceColor(surf), cs.backgroundColor, grad);
          const ink = composite(fill, cs.color);
          const ratio = WaffleTheme.color.contrast(ink, fill);
          if (!Number.isFinite(ratio) || ratio < 4.5)
            out.push(`${kind}[${describe(node)}] on ${surf}: ${Number.isFinite(ratio) ? ratio.toFixed(2) : String(ratio)}:1 (color=${ink} fill=${fill})`);
        }
      }
    }
    // Selected-row badges and non-strong counts (neutral & toned) keep >= 4.5:1 over --selection.
    const selRow = document.querySelector("#ui-row .ui-row[aria-selected=true]");
    if (!selRow) out.push("selected-row: missing #ui-row .ui-row[aria-selected=true]");
    else {
      const probes = [
        ["badge", "ui-badge", null, "Current"],
        ["badge[danger]", "ui-badge", "danger", "Failed"],
        ["count", "ui-count", null, "3"],
        ["count[warning]", "ui-count", "warning", "12"],
      ];
      for (const [desc, cls, tone, text] of probes) {
        const probe = document.createElement("span");
        probe.className = cls;
        if (tone) probe.dataset.tone = tone;
        probe.textContent = text;
        selRow.append(probe);
        try {
          const rcs = getComputedStyle(selRow), bcs = getComputedStyle(probe);
          const fill = composite(surfaceColor("--panel"), rcs.backgroundColor, bcs.backgroundColor);
          const ink = composite(fill, bcs.color);
          const ratio = WaffleTheme.color.contrast(ink, fill);
          if (!Number.isFinite(ratio) || ratio < 4.5)
            out.push(`selected-row ${desc}: ${Number.isFinite(ratio) ? ratio.toFixed(2) : String(ratio)}:1 (color=${ink} fill=${fill})`);
        } finally {
          probe.remove();
        }
      }
    }
    return [...new Set(out)];
  });
  failures.push(...problems.map(m => label + ": " + m));
}

// A severity cell's letter sits on the cell's centre by its cap height (#528), within 0.25 CSS px: centring its
// line box instead leaves the letter about 0.65 px high.
async function checkSeverityCells(page) {
  return page.evaluate(({reader, measure}) => {
    const texts = new Function("return " + reader)()(document, measure);
    try {
      const cells = [...document.querySelectorAll(".ui-gallery .ui-severity-cell")].filter(cell => cell.textContent.trim());
      if (!cells.length) return ["no lettered severity cell in the gallery"];
      return cells.flatMap(cell => {
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        while (walker.nextNode() && !walker.currentNode.data.trim());
        const letter = texts.read(walker.currentNode), box = cell.getBoundingClientRect();
        const offset = letter ? texts.capCentre(letter) - (box.top + box.bottom) / 2 : NaN;
        return Math.abs(offset) <= .25 ? [] : [`severity letter ${cell.textContent.trim()} is ${offset.toFixed(2)} px off its cell's centre`];
      });
    } finally { texts.done(); }
  }, textReaderSource());
}

// The Dialog family shows the shared dialog's states: the busy specimen holds Rename (dimmed like a disabled button)
// and keeps Cancel live, its status line is announced, and "Open one" opens the shared dialog itself, whose run is
// held the same way and whose Escape closes it while the run is pending.
async function checkDialogStates(page) {
  const out = [];
  const specimen = await page.evaluate(() => {
    const [, busy] = document.querySelectorAll("#ui-dialog .ui-gallery-dialog");
    const row = busy.querySelector(".ui-dialog-actions"), [cancel, rename] = row.querySelectorAll("button");
    return {busy:row.getAttribute("aria-busy"), status:row.querySelector(".ui-dialog-status")?.getAttribute("role"),
      cancel:[cancel.inert, getComputedStyle(cancel).opacity], rename:[rename.inert, getComputedStyle(rename).opacity]};
  });
  const want = {busy:"true", status:"status", cancel:[false, "1"], rename:[true, "0.45"]};
  if (JSON.stringify(specimen) !== JSON.stringify(want)) out.push("busy dialog specimen " + JSON.stringify(specimen) + ", expected " + JSON.stringify(want));
  await page.locator("#ui-dialog button", {hasText:"Open dialog…"}).click();
  const dlg = page.locator("dialog[open]", {has:page.locator("h2", {hasText:"Rename net"})});
  await dlg.waitFor();
  const opened = await dlg.evaluate(d => [document.activeElement === d.querySelector("input"), d.querySelector(".ui-dialog-status")?.getAttribute("role")]);
  if (opened.join() !== "true,status") out.push("live dialog opened with " + JSON.stringify(opened) + ", expected focus on Name and an announced status");
  await dlg.locator("button", {hasText:"Rename"}).click();
  const held = await dlg.evaluate(d => [d.querySelector(".ui-dialog-actions").getAttribute("aria-busy"),
    ...[...d.querySelectorAll("button")].map(b => b.textContent + ":" + b.inert)]);
  if (!held.includes("true") || !held.includes("Rename:true") || !held.includes("Cancel:false")) out.push("live dialog run held " + JSON.stringify(held));
  await page.keyboard.press("Escape");
  await dlg.waitFor({state:"detached", timeout:500}).catch(() => out.push("Escape did not close the live dialog during its run"));
  await page.getByRole("button", {name:"Open log…", exact:true}).click();
  const log = page.getByRole("dialog", {name:/^Output log/});
  if (await log.evaluate(d => d.matches(":modal"))) out.push("The modeless log blocked the gallery");
  await log.getByRole("button", {name:"Clear", exact:true}).click();
  if (await log.locator("h2").innerText() !== "Output log · Empty") out.push("Clear did not update the log title");
  await log.getByRole("button", {name:"Close", exact:true}).click();
  return out;
}

module.exports = async function gallery(browser) {
  const failures = [], styles = {}, out = opt("--out"), docs = opt("--docs");
  const families = documented();
  await checkCustomButtonHover(browser, failures);
  await checkToggleMotion(browser, failures);
  for (const profile of PROFILES) {
    const page = await browser.newPage({viewport:profile.viewport, hasTouch:profile.touch, reducedMotion:"reduce", deviceScaleFactor:1});
    await efficiencyOff(page);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    try {
      await open(page, profile);
      if (!profile.touch) await checkButtonHover(page, profile.name, failures);
      const shown = await page.evaluate(() => [...document.querySelectorAll(".ui-gallery-family")].map(s => s.dataset.family));
      if (profile.name === "light") {
        const missing = families.filter(f => !shown.includes(f)), extra = shown.filter(f => !families.includes(f));
        if (missing.length || extra.length) failures.push("gallery and docs/ui-library.md disagree: missing " + missing.join(",") + "; undocumented " + extra.join(","));
      }
      await checkTintedContrast(page, profile.name, failures);
      if (profile.name === "light") failures.push(...await checkDialogStates(page));
      // Native-behaviour policies on every specimen.
      const quirks = await page.evaluate(() => {
        const out = [];
        for (const n of document.querySelectorAll(".ui-gallery-stage *")) {
          if (!n.getClientRects().length) continue;
          const cs = getComputedStyle(n), name = n.localName + "." + [...n.classList].join(".");
          const orbit = n.matches("canvas.ui-viewport[data-interaction=orbit]");
          if (orbit && cs.cursor !== "grab") out.push("orbit cursor " + cs.cursor + " on " + name);
          if (!orbit && /pointer|grab/.test(cs.cursor) && !n.matches("a[href]")) out.push("cursor " + cs.cursor + " on " + name);
          const field = n.closest("input,textarea,[contenteditable=true],.ui-selectable,pre,code,output");
          if (!field && cs.userSelect !== "none" && [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim())) out.push("selectable text " + name);
        }
        return [...new Set(out)];
      });
      failures.push(...quirks.map(q => profile.name + ": " + q));
      // A pointer press never shows a ring; keyboard focus always does.
      const button = page.locator("#ui-button .ui-button").first();
      await button.click();
      const pressed = await button.evaluate(n => getComputedStyle(n).outlineStyle);
      if (pressed !== "none") failures.push(profile.name + ": focus ring after a pointer press (" + pressed + ")");
      // Reach each focus specimen with the keyboard (Shift+Tab, Tab), as a user would.
      const rings = [];
      const targets = page.locator("[data-gallery-focus]");
      for (let i = 0, n = await targets.count(); i < n; i++) {
        const spec = targets.nth(i);
        const target = (await spec.evaluate(n => n.matches("button,input,select,textarea"))) ? spec : spec.locator("button,input").first();
        await target.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        const ring = await target.evaluate(n => {
          const hasRing = el => { const cs = getComputedStyle(el); return cs.outlineStyle !== "none" || cs.boxShadow !== "none"; };
          const frame = n.closest(".ui-stepper,.ui-field-measure,.ui-composer");
          return n === document.activeElement && document.documentElement.dataset.focusNav === "keys" && (hasRing(n) || (!!frame && hasRing(frame)));
        });
        if (!ring) rings.push(await target.evaluate(n => n.className));
      }
      await page.mouse.click(4, 4);
      failures.push(...rings.map(r => profile.name + ": no keyboard focus ring on " + r));
      // Stepper minus/plus icons sit dead-centre inside their full-height buttons.
      const stepperOff = await page.evaluate(() => {
        const out = [];
        for (const stepper of document.querySelectorAll("#ui-stepper .ui-stepper")) {
          const box = stepper.getBoundingClientRect();
          for (const btn of stepper.querySelectorAll(".ui-stepper-button")) {
            const br = btn.getBoundingClientRect(), svg = btn.querySelector("svg.icon");
            if (!svg) { out.push("missing icon in stepper button"); continue; }
            const ir = svg.getBoundingClientRect();
            const dy = (ir.top + ir.height / 2) - (br.top + br.height / 2);
            const dx = (ir.left + ir.width / 2) - (br.left + br.width / 2);
            if (Math.abs(dy) > 0.5 || Math.abs(dx) > 1) out.push(`stepper icon off-centre dx=${dx.toFixed(2)} dy=${dy.toFixed(2)}`);
            if (Math.abs(br.height - (box.height - 2)) > 0.5) out.push(`stepper button height ${br.height} vs box ${box.height}`);
          }
        }
        return out;
      });
      failures.push(...stepperOff.map(m => profile.name + ": " + m));
      failures.push(...(await checkSeverityCells(page)).map(m => profile.name + ": " + m));
      // The computed face of every specimen root. A block padding that places capitals follows the font (1cap, a "normal"
      // line, the lift of its fields), so it is read for one font on every machine: capitals of .7 em, such a line of 20 px.
      styles[profile.name] = await page.evaluate(FACE => {
        const out = {};
        const padding = n => {
          const cs = getComputedStyle(n), style = n.getAttribute("style"), size = parseFloat(cs.fontSize), line = cs.lineHeight;
          n.style.transition = "none"; n.style.scrollMarginTop = "1cap";
          const cap = parseFloat(cs.scrollMarginTop);
          n.style.lineHeight = line === "normal" ? "20px" : line; n.style.setProperty("--field-text-lift", "0px");
          if (cap) n.style.fontSize = .7 * size * size / cap + "px";
          const top = +parseFloat(cs.paddingTop).toFixed(2) + "px";
          if (style === null) n.removeAttribute("style"); else n.setAttribute("style", style);
          return top;
        };
        for (const fam of document.querySelectorAll(".ui-gallery-family")) {
          fam.querySelectorAll(".ui-gallery-specimen").forEach((spec, i) => {
            const label = fam.dataset.family + "/" + spec.querySelector(".ui-gallery-caption").textContent;
            [...spec.querySelector(".ui-gallery-stage").children].forEach((n, j) => {
              const cs = getComputedStyle(n);
              out[label + "/" + j] = n.localName + "." + [...n.classList].sort().join(".") + " " + FACE.map(p => p === "padding-top" ? padding(n) : cs.getPropertyValue(p)).join("|");
            });
          });
        }
        return out;
      }, FACE);
      if (errors.length) failures.push(profile.name + ": page errors " + errors.join(" | "));
      if (out || docs) {
        const height = await page.evaluate(() => document.querySelector(".ui-gallery").scrollHeight);
        await page.setViewportSize({width:profile.viewport.width, height:Math.min(height, 16000)});
        if (out) { fs.mkdirSync(out, {recursive:true}); await page.screenshot({path:path.join(out, "gallery-" + profile.name + ".png")}); }
        if (docs && profile.name === "light") {
          const dir = path.join(ROOT, "docs/ui-library");
          fs.mkdirSync(dir, {recursive:true});
          for (const f of shown) await page.locator("#ui-" + f).screenshot({path:path.join(dir, f + ".png")});
        }
      }
      // Also verify badge, count, avatar and notice contrast across all remaining built-in themes.
      if (profile.name === "dark") {
        const extraThemes = await page.evaluate(async () => {
          const L = await WaffleLazy.need("WaffleThemes");
          return ["hc", "classic", ...L.BUILTIN_IDS];
        });
        for (const themeId of extraThemes) {
          await page.evaluate(id => {
            if (WaffleTheme.PRESETS[id]) WaffleTheme.set({preset: id, followSystem: false, accent: ""}, {persist: false});
            else WaffleThemes.select(id, {persist: false});
          }, themeId);
          await checkTintedContrast(page, themeId, failures);
        }
        // Custom hc-light themes receive data-hc and use opaque --soft instead of translucent --button-face.
        const customHcErr = await page.evaluate(() => {
          const id = WaffleThemes.saveUser({"atrium-theme": 1, name: "Gallery HC Light", type: "hc-light"});
          try {
            WaffleThemes.select(id, {persist: false});
            const root = document.documentElement, hasHc = root.hasAttribute("data-hc");
            const btnFace = getComputedStyle(root).getPropertyValue("--button-face").trim();
            if (!hasHc) return "custom hc-light missing data-hc attribute";
            if (btnFace) return "custom hc-light unexpectedly set --button-face=" + btnFace;
            return null;
          } finally {
            WaffleThemes.removeUser(id);
          }
        });
        if (customHcErr) failures.push("custom-hc-light: " + customHcErr);
      }
    } catch (error) { failures.push(profile.name + ": " + error.message.split("\n")[0]); }
    finally { await page.close(); }
  }
  if (opt("--update")) fs.writeFileSync(STYLES, JSON.stringify(styles, null, 1) + "\n");
  else if (fs.existsSync(STYLES)) {
    const want = JSON.parse(fs.readFileSync(STYLES, "utf8"));
    for (const profile of Object.keys(want)) for (const key of new Set([...Object.keys(want[profile]), ...Object.keys(styles[profile] || {})]))
      if (want[profile][key] !== styles[profile]?.[key]) failures.push(`${profile} ${key}: ${want[profile][key]} → ${styles[profile]?.[key]}`);
  } else failures.push("tests/maintenance/ui-gallery-styles.json is missing: run with --update after checking the gallery");
  assert.equal(failures.length, 0, failures.slice(0, 40).join("\n"));
  console.log("PASS UI gallery: " + families.length + " families in light, dark and touch; policies, focus, button hover and component faces match");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => { console.error(error.message); process.exitCode = 1; });
}
