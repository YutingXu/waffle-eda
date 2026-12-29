"use strict";
// How Waffle writes a text (docs/ui-library.md › Words): sentence case, "and", no stray sign, and one word for one act.
// tests/editor/i18n.cjs reads the menus with it and tests/maintenance/raw-words.cjs every other text.

// Names that keep their capital inside a phrase. Waffle's own panel and window names are not here: in a label they are
// lower case ("Show in messages"), and a sentence quotes them as they are written ("the Signals panel").
const PROPER = new Set(["Altium", "Designer", "Draftsman", "Escape", "Excellon", "Finder", "Gerber", "Gerbers", "Git", "Protel", "Waffle", "Zip"]);
// Two capitals or a digit make an acronym or a format; a single letter is a name.
const capitalOk = (w, names) => {
  const name = w.split(/[-'’®]/)[0]; // "Altium-style", "Figma's"
  return !/^[A-Z]/.test(w) || /\d|^[A-Z][^-]*[A-Z]/.test(w) || name.length === 1 || PROPER.has(name) || !!names?.has(name);
};
// A placeholder is a word of its own, and the menu a path inside a sentence starts from keeps its capital.
const plainOf = text => text.replace(/\{[^{}]*\}/g, "x").replace(/[A-Z][\w-]*(?= [›»→] )/g, w => w.toLowerCase());
// The first word after a label's first that has a capital it should not have. A path, a colon and a full stop start anew.
function titleCase(text, names) {
  for (const segment of plainOf(text).split(/ › | » | → |: |[.?!] /))
    for (const w of (segment.match(/[A-Za-z][\w’'®+-]*/g) || []).slice(1)) if (!capitalOk(w, names)) return w;
  return "";
}
module.exports = {capitalOk, plainOf, titleCase};
