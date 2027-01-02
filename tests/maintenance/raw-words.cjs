"use strict";
// The program's own words in a text a person reads. No string in an app script or a commands.json, and no text or
// title in index.html, may name one of Waffle's files
// ("(rules.js)", "resistor_chip.yaml"), a module by its global ("WaffleZip is not loaded"), a formula in code, or a
// window or product by a name that it no longer has. A string is a text when it has a space or is one
// capitalised word.
// Say what the person sees: "The rules module is not loaded.", "Layer stack manager › Via types".
// Node only: the JavaScriptCore shim cannot list folders.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {appScripts, scan} = require("../support/app-scripts.cjs");
const {capitalOk, plainOf, titleCase} = require("../support/ui-words.cjs");

const RAW = [
  [/(?<![\w/:-])(?:[\w-]+\/)*[\w-]+\.(?:c?js|py|css|rs|ya?ml)\b/, "a file name"],
  [/\bWaffle[A-Z]\w+(?:\.\w+)* (?:is|are) |(?:needs?|requires?) Waffle[A-Z]|\(Waffle[A-Z][\w.]+\)/, "a module's global name"],
  [/\bhypot\(/, "a formula in code"],
  [/(?<!["-])\batrium\b(?![-"\\])/i, "the former product name"],
  [/\bDraftsman\b/, "another product's name (drawing)"],
  [/\bPDN Analyzer\b|\bTemperature Rise Map\b|(?<!Altium's )\bLayer Stack Manager\b|\bView Configuration\b|\bMouse and Camera\b/, "a window by a name it does not have"],
  [/\bS-expression\b/i, "a file format's inner name"],
];
// Texts that name a file or a global because their reader works with it, or that no person reads: by script, with the
// words that make it so.
const KEPT = {
  "extension-template.js": [/./, "the files of a new extension, for its author"],
  "shell/extension-host/extension-dev.js": [/a folder with waffle-extension\.json, main\.js/, "the files of a new extension, for its author"],
  "packages/history-diff-merge/git-picker.js": [/--install-merge-driver/, "a command to run"],
  "packages/notebook-authoring/notebook-media.js": [/importScripts/, "code"],
  "shell/canvas-host/canvas-gpu.js": [/flat in vec4|uniform vec/, "a shader"],
  "third-party.js": [/^(?:Mozilla PDF\.js|zip\.js DEFLATE encoder)$/, "other projects' names"],
  "shell/workbench/tool-window.js": [/^link\[href/, "a selector"],
  "shell/ui/dialog.js": [/await WaffleLazy\.need/, "for the author of a dialog"],
};

// How a text is written (docs/ui-library.md › Words): a label in sentence case, no run of capitals in a sentence, "and",
// no "(s)", no hint in a caption, no "…" in a placeholder, and Close and Try again for the acts they name.
// Names that keep their capital: other programs, people, fonts' and symbols' names, keys.
// Butter is the command set whose IDs start with butter., also in releases with another name.
const NAMES = new Set(("Butter European KiCad Eagle Fusion Allegro Classic Pro Mac Windows Linux Tailscale Figma Claude Codex Excel Markdown Unicode Touchstone Specctra Octopart Nexar Raspberry Arduino Adafruit Pi " +
  "Uno Feather Gbps Hammerstad Hausdorff Laplace Manhattan Morgan Dk Df Kf Zeven Rdc Vref Vinl Vinh Tj Rev " +
  "Backspace Delete Enter Tab Space Shift Alt Ctrl Mod Left Right Esc Untitled").split(" "));
// Names that are data: a file, a rule set or a person's project holds them as they are, so a text quotes them so. They are
// read where they are defined: layers, rules, stackup and finish names, pin types, keys and fonts.
const NAMED_IN = ["kernel/model/layers.js", "kernel/model/net-ties.js", "kernel/records/project-rules.js", "packages/drc/rules.js", "packages/drc/drc-findings.js",
  "packages/drc/drc-fixes.js", "packages/drc/rule-sets.js", "packages/fab-outputs/fab-presets.js", "packages/fab-outputs/fab-profiles.js", "packages/pcb-stackup/stackup.js",
  "packages/pcb-stackup/stackup-materials.js", "packages/erc/erc.js", "packages/view3d/collision-3d.js", "packages/schematic-authoring/dynamic-symbol.js",
  "packages/pcb-editing/pcb-text-inspector.js", "packages/notebook-authoring/notebook-fonts.js", "shell/commands-keymap/keymap.js"];
// Files that read or write another program's files: a short text there is that file's word.
const EXCHANGE = /^packages\/(?:import-export-[\w-]+|translator-worker|mcad-dxf)\/|^packages\/fab-outputs\/(?:odb|ipc|pick-and-place|release-odb)|^packages\/library\/library-import|^shared\/|^translator-table/;
// Names of more than one word: the parameters and columns that part lists have, authors, and other programs' things.
const PHRASES = new RegExp("(?:" + ["(?:Manufacturer|Supplier) Part Number", "(?:LCSC|Mfg) Part #", "Unit Price", "Part Choices", "Series Pins", "Pin Name", "JLC Part Type", "Basic/Extended Part", "Description / Value",
  "(?:Rated )?(?:Voltage|Creepage)(?: Distance)?", "Brooks & Adam", "Hammerstad & Jensen", "Kirschning & Jansen", "Horowitz & Hill", "Monte Carlo", "Backward Euler", "(?:VS|Claude) Code", "Claude Desktop", "LM Studio",
  "EasyEDA Standard", "Fusion Electronics", "ODB\\+\\+ Design", "Web Crypto", "Magic Mouse", "Reduce Motion", "Low Power Mode", "Power Saver"].join("|") + ")(?!\\w)", "g");
// A sentence that compares with another program, or cites a book or a standard, quotes its words.
const QUOTES = /Altium|KiCad|Eagle|EasyEDA|Claude|Copilot|VS Code|MCP: |Recycle Bin|\(\d{4}\)| ed\.|IEC 60028|NBS/;
// A query, a font list or a file's text.
const CODE = /^["'<]|\w\('|^Comment Like|^\[IBIS Ver\]|^Protel for Windows|^\\n/;
// Texts that keep an old word or a capital, by script, with the reason.
const AS_IS = {
  "packages/insights/insights-ui.js": [/^Dismiss$/, "declines a suggestion, and the project remembers it"],
  "packages/bom/bom-ui.js": [/^Dismiss$/, "declines a suggestion, and the project remembers it"],
  "packages/eco-netlist/eco-view.js": [/^Done$/, "a state, and Altium's column"],
  "packages/editor-tools/drop-ui.js": [/^Done$/, "a state"],
  "packages/onboarding-compat/welcome.js": [/^Done$|^AI assistants \(optional\)$/, "a state, and a step that may be left out"],
  "shell/commands-keymap/scripting.js": [/^Done$/, "a state"],
  "shell/canvas-host/frame-monitor.js": [/^Retry$/, "the measured operation's name"],
  "packages/eco-netlist/eco.js": [/^(?:Link|Add|Remove|Change|Rename|Pad|Net|Differential|Design) [A-Z]\w+$/, "the groups' names in a headless answer"],
  "packages/drawings/drawing-templates.js": [/^(?:ISO|ANSI|Fabrication|Assembly) .*(?:Landscape|Portrait|Drawing)$/, "templates' stored names"],
  "packages/schematic-authoring/sch-appearance.js": [/^Drawn By:$/, "Altium's Standard title block"],
  "packages/onboarding-compat/vscode-theme.js": [/^(?:Ember Night|Paper Studio|Signal Contrast)$|"name"/, "themes' names"],
  "packages/library/symbol-wizard.js": [/^Pin name Pin Type$/, "a datasheet's table"],
  "packages/pcb-stackup/stackup.js": [/^ Silk Screen$/, "KiCad's word in its file"],
  "packages/fab-outputs/ipc356.js": [/Bare-Board Test Netlist/, "the standard's title"],
  "shell/commands-keymap/keymap-presets.js": [/./, "other programs' commands"],
  "shell/problems-diagnostics/messages.js": [/^Fatal Error$/, "the word an exported report has, as Altium's"],
  "shell/project-io-staging/external-tools.js": [/^C:/, "a path"],
  "shell/ui/gallery.js": [/^(?:Gerber Studio|IPC Tools)$|Sensor board|Low cost|Evaluation kit/, "names a person gave"],
  "shell/workbench/start-page.js": [/Sensor interface demo/, "a project's name"],
  "shell/workbench/about.js": [/./, "licences and notices"],
  "third-party.js": [/./, "licences and notices"],
  "shared/parsers/mcad-xml.js": [/^A bare & near/, "the sign itself"],
};
const label = t => !t.piece && /^[A-Z]/.test(t.v) && !/[.!?]$|[.!?] |\s$|[;,=<>{}\\]/.test(t.v) && t.v.split(" ").length <= 6;
// A part after "·", or in brackets, starts anew ("Type I · Tented", "Annular Ring (vias)").
const NUMBERED = /\b[A-Z][\w-]* (?=[\dIVX]+\b)/g; // "Class 2", "Mid-Layer 1"
// A panel's or a window's close button is named by its title, as the dock and the library name it ("Close Messages").
const labelCase = v => { for (const part of v.replace(/^Close [A-Z][a-z]+$|“[^”]*”/g, "x").split(/ · | \(/)) { const w = titleCase(part.replace(NUMBERED, ""), NAMES); if (w) return w; } return ""; };
const names = []; // those of NAMED_IN
const known = new Map(); // first word -> the labels and names that start with it, the longest first
const learn = v => { const text = v.replace(/…$/, ""), first = text.split(" ")[0]; if (!known.has(first)) known.set(first, new Set()); known.get(first).add(text); return text; };
// The first capitalised word that stands directly after another one where no label or name of the app is quoted.
function capitals(v) {
  const plain = plainOf(v.replace(/"[^"]*"|“[^”]*”|[^\s(]+\([^)]*\)/g, "x").replace(NUMBERED, "x ")), words = /(?<![\w.\-/&$'’])[A-Z][\w’'®+-]*/g;
  let end = -1, first = false, m;
  while ((m = words.exec(plain))) {
    const before = plain.slice(0, m.index).replace(/[ "“'‘([]+$/, ""), starts = !before || /[.!?:·›|•—…→>,/=+⌘;\d)%–↔]$/.test(before);
    const name = [...known.get(m[0]) || []].filter(l => plain.startsWith(l, m.index) && !/\w/.test(plain[m.index + l.length] || "")).sort((a, b) => b.length - a.length)[0];
    const ok = capitalOk(m[0], NAMES), next = !starts && end >= 0 && /^[ -]+["“'‘(]*$/.test(plain.slice(end, m.index));
    if (name?.includes(" ")) { words.lastIndex = m.index + name.length; end = -1; continue; }
    if (next && !ok && !(first && name)) return m[0];
    end = ok && !starts ? -1 : m.index + m[0].length; first = starts;
  }
  return "";
}
function writing(file, t) {
  if (t.code || CODE.test(t.v) || AS_IS[file]?.[0].test(t.v)) return "";
  const v = t.v.replace(PHRASES, "x");
  if (/^(?:Dismiss|Retry|Try Again|Got it|Not now|Okay|Done)$/i.test(v) && v !== "Try again") return "an old button word (Close, Try again)";
  if (/[A-Za-z] & [A-Za-z]|»/.test(v) ) return "a sign for a word (and, ›)";
  if (/[a-z]\((?:s|es)\)|\((?:optional|comma[- ]separated)\)/.test(v)) return "a note in brackets (count the noun; a placeholder or a help line)";
  if (t.placeholder && /[a-z]…$/.test(v)) return "“…” in a placeholder";
  if (label(t)) { const w = EXCHANGE.test(file) ? "" : labelCase(names.reduce((text, name) => text.replaceAll(name, "x"), v)); return w && "Title Case “" + w + "”"; }
  const w = QUOTES.test(t.v) ? "" : capitals(v);
  return w && "capitals in a sentence “" + w + "”";
}

// The texts of a script or a JSON file: [{line, v, piece, code, placeholder}], every piece of a template among them. The
// scanner leaves the text of a piece before a substitution to its reader. piece: a part of a text built with + or ${}.
// code: compared, split or a key, so nobody reads it.
const texts = (file, src) => {
  const all = scan(src);
  return all.map((t, i) => {
    if (t.t !== "str" && t.t !== "tmpl") return null;
    const before = all[i - 1]?.v, after = all[i + 1]?.v;
    return {line: t.line, v: (t.v ?? /^[^`$]*/.exec(src.slice(t.i + 1))[0]).replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\\(["'`])/g, "$1"),
      piece: t.t === "tmpl" || before === "+" || after === "+",
      code: /^[=!]==?$/.test(before) || /^[=!]==?$/.test(after) || before === "case" || after === "." || after === "in" || after === ":" && /^[{,]$/.test(before),
      placeholder: /^[:=]$/.test(before) && all[i - 2]?.v === "placeholder"};
  }).filter(t => t && / |^[A-Z][a-z]+$/.test(t.v) && !KEPT[file]?.[0].test(t.v));
};
// The texts of a page: between its tags, and in the attributes that are read out or shown.
const pageTexts = html => [...html.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/g, all => all.replace(/[^\n]/g, " "))
  .matchAll(/>([^<>]*\S[^<>]*)<|\s(?:title|aria-label|placeholder|alt|data-label)="([^"]*)"/g)]
  .map(m => ({line: html.slice(0, m.index).split("\n").length, v: (m[1] ?? m[2]).trim().replace(/&amp;/g, "&")}));

const {files, source} = appScripts(), root = path.join(__dirname, "../.."), read = file => fs.readFileSync(path.join(root, file), "utf8");
const under = (folder, wanted) => fs.readdirSync(path.join(root, folder), {recursive: true}).map(file => file.split(path.sep).join("/")).filter(file => wanted.test(file)).map(file => folder + "/" + file);
const shown = new Map(); // file -> its texts
for (const file of files) {
  const src = source(file);
  if (/^(?:"use strict";\s*)?\/\/ Generated by /.test(src) || /^locales\/|\/vendor\//.test(file)) continue; // read where it is written
  shown.set(file, texts(file, src));
}
const commands = under("app", /(?:^|\/)commands\.json$|\/descriptors\/[\w-]+\.json$/), bundled = under("extensions", /^(?!examples|template|developer)[\w-]+\/(?:main\.js|manifest\.json)$/);
assert.ok(commands.length > 10 && bundled.length > 8, "the commands' titles and the bundled extensions are read");
for (const file of [...commands, ...bundled]) shown.set(file, texts(file, read(file)));
shown.set("index.html", pageTexts(read("app/index.html")));
for (const file of NAMED_IN) assert.ok(shown.has(file), file + " defines names and is read");
for (const [file, list] of shown) for (const t of list) if (label(t)) {
  if (!labelCase(t.v)) learn(t.v); else if (NAMED_IN.includes(file)) names.push(learn(t.v));
}
names.sort((a, b) => b.length - a.length);
const found = [];
for (const [file, list] of shown) for (const t of list) {
  for (const [pattern, what] of RAW) {
    const hit = pattern.exec(t.v);
    if (hit) found.push(`${file}:${t.line}: ${what}: "${t.v.slice(Math.max(0, hit.index - 40), hit.index + hit[0].length + 30).trim()}"`);
  }
  const what = writing(file, t);
  if (what) found.push(`${file}:${t.line}: ${what}: "${t.v.slice(0, 120).trim()}"`);
}
for (const [text, bad] of [["Import needs the ZIP module (zip.js).", true], ["PDN losses need the PDN Analyzer module.", true], ["Open the Layer stack manager.", false], ["Altium's Layer Stack Manager data", false]])
  assert.equal(RAW.some(([pattern]) => pattern.test(text)), bad, text);
for (const [v, bad] of [["Open Messages", true], ["Show in messages", false], ["Notes & canvas", true], ["Dismiss", true], ["Close", false], ["Nested type (optional)", true], ["Net / Bus", true],
  ["Could not run Design Rule Check.", true], ["Add a Matched Lengths rule for it.", false], ["Type V · Filled", false], ["Open the Layer stack manager.", false]])
  assert.equal(!!writing("x.js", {v}), bad, v);
assert.deepEqual(found, [], found.length + " texts use words or writing that Waffle does not (docs/ui-library.md › Words):\n" + found.join("\n"));
console.log("Raw words: none in " + shown.size + " files' texts");
