"use strict";
// What the keys of common keyboards type, and every press on them as the browsers send it to the page.
// By physical key: [plain, with Shift, with AltGr or Option, with Option and Shift].
const table = rows => Object.fromEntries(rows.map(([code, ...typed]) => [code, typed]));
const letters = (map = {}) => [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map(c => { const k = map[c] || c.toLowerCase(); return ["Key" + c, k, k.toUpperCase()]; });
const digits = (plain, shift, alt = [], both = []) => [..."1234567890"].map((d, i) => ["Digit" + d, plain[i], shift[i], alt[i], both[i]]);
const LETTERS = {DE: {Y: "z", Z: "y"}, FR: {Q: "a", A: "q", W: "z", Z: "w", M: ","},
  RU: Object.fromEntries([..."QWERTYUIOPASDFGHJKLZXCVBNM"].map((c, i) => [c, "йцукенгшщзфывапролдячсмить"[i]]))};
const US = [["Minus", "-", "_"], ["Equal", "=", "+"], ["BracketLeft", "[", "{"], ["BracketRight", "]", "}"], ["Backslash", "\\", "|"], ["Semicolon", ";", ":"], ["Quote", "'", '"'], ["Backquote", "`", "~"], ["Comma", ",", "<"], ["Period", ".", ">"], ["Slash", "/", "?"]];
const DE = [["Equal", "Dead", "Dead"], ["BracketLeft", "ü", "Ü"], ["Semicolon", "ö", "Ö"], ["Quote", "ä", "Ä"], ["Backquote", "Dead", "°"], ["Comma", ",", ";"], ["Period", ".", ":"], ["Slash", "-", "_"]];
const RU = [["Minus", "-", "_"], ["Equal", "=", "+"], ["BracketLeft", "х", "Х"], ["BracketRight", "ъ", "Ъ"], ["Semicolon", "ж", "Ж"], ["Quote", "э", "Э"], ["Comma", "б", "Б"], ["Period", "ю", "Ю"]];
const french = letters(LETTERS.FR).filter(([code]) => code !== "KeyM").concat([["KeyM", ",", "?"], ["Semicolon", "m", "M"], ["BracketLeft", "Dead", "Dead"], ["IntlBackslash", "<", ">"], ["Quote", "ù", "%"], ["Comma", ";", "."]]);
const LAYOUTS = {
  pc: {
    US: table([...letters(), ...digits("1234567890", "!@#$%^&*()"), ...US]),
    UK: table([...letters(), ...digits("1234567890", '!"£$%^&*()'), ...US, ["Backslash", "#", "~"], ["IntlBackslash", "\\", "|"], ["Quote", "'", "@"], ["Backquote", "`", "¬"]]),
    German: table([...letters(LETTERS.DE), ...digits("1234567890", '!"§$%&/()=', [, "²", "³", , , , "{", "[", "]", "}"]), ...DE, ["Minus", "ß", "?", "\\"], ["BracketRight", "+", "*", "~"], ["Backslash", "#", "'"], ["IntlBackslash", "<", ">", "|"]]),
    French: table([...french, ...digits("&é\"'(-è_çà", "1234567890", [, "~", "#", "{", "[", "|", "`", "\\", "^", "@"]), ["Minus", ")", "°", "]"], ["Equal", "=", "+", "}"], ["BracketRight", "$", "£", "¤"], ["Backslash", "*", "µ"], ["Backquote", "²"], ["Period", ":", "/"], ["Slash", "!", "§"]]),
    Russian: table([...letters(LETTERS.RU), ...digits("1234567890", '!"№;%:?*()'), ...RU, ["Backslash", "\\", "/"], ["Backquote", "ё", "Ё"], ["Slash", ".", ","]])
  },
  mac: {
    US: table([...letters(), ...digits("1234567890", "!@#$%^&*()"), ...US]),
    UK: table([...letters(), ...digits("1234567890", "!@£$%^&*()", [, , "#"]), ...US]),
    German: table([...letters(LETTERS.DE), ["KeyL", "l", "L", "@"], ["KeyN", "n", "N", "Dead"], ...digits("1234567890", '!"§$%&/()=', "¡“¶¢[]|{}≠", [, , , , , , "\\"]), ...DE, ["Minus", "ß", "?", "¿"], ["BracketRight", "+", "*", "±"], ["Backslash", "#", "'", "‘"], ["IntlBackslash", "<", ">"]]),
    French: table([...french, ["KeyL", "l", "L", "¬", "|"], ...digits("&é\"'(§è!çà", "1234567890", [, "ë", "“", "‘", "{", "¶", "«", "¡", "Ç", "ø"], ["´", "™", "”", "’", "[", "å", "»", "Û", "Á", "Ø"]), ["Minus", ")", "°", "}", "]"], ["Equal", "-", "_", "—"], ["BracketRight", "$", "*", "€"], ["Backslash", "`", "£", "@", "#"], ["Backquote", "@", "#"], ["Period", ":", "/", "÷", "\\"], ["Slash", "=", "+", "≠"]]),
    Russian: table([...letters(LETTERS.RU), ...digits("1234567890", '!"№%:,.;()'), ...RU, ["Backslash", "ё", "Ё"], ["Backquote", "]", "["], ["Slash", "/", "?"]])
  }
};
const NAMED = ["Tab", "Enter", "Escape", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space", "ContextMenu", ...Array.from({length: 12}, (_, i) => "F" + (i + 1))];
const CTRL = 1, SHIFT = 2, ALT = 4, META = 8;
const event = (key, code, m) => ({key, code, ctrlKey: !!(m & CTRL), shiftKey: !!(m & SHIFT), altKey: !!(m & ALT), metaKey: !!(m & META)});
// Every key with every set of modifiers. AltGr on Windows types its character with no modifier or as Ctrl+Alt; Option on a
// Mac types a symbol, but not with Ctrl or ⌘.
function presses(platform, layout) {
  const mac = platform === "mac", out = [], add = (key, code, m) => { if (key) out.push(event(key, code, m)); };
  for (let m = 0; m < 16; m++) {
    if (!mac && m & META) continue;
    for (const [code, [plain, shift, alt, both]] of Object.entries(LAYOUTS[platform][layout])) {
      add(mac && m & ALT && !(m & (CTRL | META)) ? (m & SHIFT ? both : alt) || "ƒ" : m & SHIFT ? shift : plain, code, m);
      if (!mac && !(m & (ALT | SHIFT | CTRL))) { add(alt, code, 0); add(alt, code, CTRL | ALT); }
    }
    for (const name of NAMED) add(name === "Space" ? " " : name, name, m);
  }
  return out;
}
module.exports = {LAYOUTS, presses, event};
