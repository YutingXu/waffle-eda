"use strict";

globalThis.WaffleShortcut = (() => {
  // Menu-style text uses "inline". Running prose can use "inline-keycap"
  // to keep each physical key separate on the same text baseline.
  function render(binding, {variant = "keycap", node = document.createElement("kbd")} = {}) {
    const K = globalThis.WaffleKeymap, D = node.ownerDocument;
    node.classList.add("ui-shortcut");
    node.dataset.variant = variant;
    if (!binding) { node.replaceChildren(); return node; }
    const names = K.displayKeys(binding, true);
    const words = names.map(keys => keys.join("+"));
    const inline = variant === "inline";
    const steps = inline ? K.displayParts(binding).map(text => [text]) : K.displayKeys(binding);
    const chords = steps.map((keys, index) => {
      const chord = D.createElement("span");
      chord.className = "ui-shortcut-step";
      chord.setAttribute("aria-hidden", "true");
      // A step of more than one key: the inline variant draws it as one cap, so the step carries it for the gap.
      if (names[index].length > 1) chord.dataset.chord = "";
      for (const [keyIndex, key] of keys.entries()) {
        const cap = D.createElement("span"), glyph = D.createElement("span"), visual = D.createElement("span");
        cap.className = "ui-shortcut-cap";
        // One glyph (P, W, ⌘, ⏎) draws a square cap of one fixed size, so caps never vary with glyph width.
        if (Array.from(key).length === 1) cap.dataset.single = "";
        glyph.className = "ui-shortcut-glyph";
        visual.className = "ui-shortcut-visual";
        visual.textContent = key;
        glyph.append(visual);
        cap.append(glyph);
        chord.append(cap);
        if (K.mac) globalThis.WaffleHost?.macShortcutBadge?.(cap, visual, (inline ? words[index] : names[index][keyIndex]));
      }
      return chord;
    });
    const spoken = D.createElement("span");
    spoken.className = "shortcut-spoken visually-hidden";
    spoken.textContent = words.join(", then ");
    node.replaceChildren(...chords, spoken);
    return node;
  }

  return {render};
})();
