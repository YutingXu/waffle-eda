"use strict";
// Installed at document start for ui.sh (HARNESS_EARLY_PROBE). The editor takes the canvas's wheel, trackpad
// pinch and pointer events in a capture listener on window and stops them there, so a listener the probes add
// once the app runs never hears them. This one is registered first: ui-probes.js observe() adds to it.
globalThis.__uiObservers = new Set();
for (const type of ["wheel", "gesturestart", "gesturechange", "gestureend"])
  addEventListener(type, e => {for (const see of globalThis.__uiObservers) see(e);}, {capture: true, passive: true});
