"use strict";
// Who has the keyboard after the mouse: what a click or a tap on the frame around the drawing opened (a menu, a dialog, a palette)
// gives it back to the drawing; what a key opened gives it back to its button (shell.js, opener; browser-frame-focus.cjs).
// Runs in the page: page.evaluate(onDrawing), or page.waitForFunction(onDrawing) while something is still closing.
exports.onDrawing = () => document.activeElement === WaffleNavHost.canvas();
