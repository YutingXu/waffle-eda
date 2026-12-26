"use strict";

// A pointer drag on a handle (a splitter, sash, grip, title bar or swipe divider) ends when its
// capture ends: a release, a cancel, or the capture lost to another element. Of a release outside the
// window the page may hear nothing: the next press of that pointer ends the drag too. A handle removed
// mid-drag (Escape closed its panel or dialog) hears none of them: Chromium sends the lost capture
// to the document and the release to whatever is under the pointer. So the end is heard on the
// window, before anything below can stop it, and a drag that keeps state outside its handle (a body
// class, a module variable, a saved size) never outlives it. docs/design-system.md › Layers.
//
// follow(handle, down, {move, end}) captures down's pointer on handle, calls move(e) for each move of
// that pointer and end(e) once, where e.type says how it ended ("pointerup" commits; e is null when
// the returned stop() ended it). ended(down, end, win) only hears how a press ends, for one whose pointer another holds
// (the canvas holds its own). Loaded eagerly: the editor's own sashes use it.
globalThis.WafflePointerDrag = (() => {
  const G = globalThis;
  const ENDS = ["pointerup", "pointercancel", "lostpointercapture", "pointerdown"];
  function ended(down, end, win = G) {
    let done = false;
    const heard = e => { if (e.pointerId === down.pointerId) finish(e); };
    function finish(e) {
      if (done) return;
      done = true;
      for (const type of ENDS) win.removeEventListener(type, heard, true);
      end(e);
    }
    for (const type of ENDS) win.addEventListener(type, heard, true);
    return () => finish(null);
  }
  function follow(handle, down, {move, end} = {}) {
    const id = down.pointerId;
    const moved = e => { if (e.pointerId === id) move?.(e); };
    const stop = ended(down, e => { handle.removeEventListener("pointermove", moved); end?.(e); }, handle?.ownerDocument?.defaultView || G);
    handle.addEventListener("pointermove", moved);
    try { handle.setPointerCapture?.(id); } catch { /* a synthetic or already released pointer */ }
    return stop;
  }
  return Object.freeze({follow, ended});
})();
