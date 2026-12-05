"use strict";

// A pointer drag on a handle (a splitter, sash, grip, title bar or swipe divider) ends when its
// capture ends: a release, a cancel, or the capture lost to another element. A handle removed
// mid-drag (Escape closed its panel or dialog) hears none of them: Chromium sends the lost capture
// to the document and the release to whatever is under the pointer. So the end is heard on the
// window, before anything below can stop it, and a drag that keeps state outside its handle (a body
// class, a module variable, a saved size) never outlives it. docs/design-system.md › Layers.
//
// follow(handle, down, {move, end}) captures down's pointer on handle, calls move(e) for each move of
// that pointer and end(e) once, where e.type says how it ended ("pointerup" commits; e is null when
// the returned stop() ended it). Loaded eagerly: the editor's own sashes use it.
globalThis.WafflePointerDrag = (() => {
  const G = globalThis;
  const ENDS = ["pointerup", "pointercancel", "lostpointercapture"];
  function follow(handle, down, {move, end} = {}) {
    const id = down.pointerId;
    const win = handle?.ownerDocument?.defaultView || G;
    let done = false;
    const moved = e => { if (e.pointerId === id) move?.(e); };
    const ended = e => { if (e.pointerId === id) finish(e); };
    function finish(e) {
      if (done) return;
      done = true;
      handle.removeEventListener("pointermove", moved);
      for (const type of ENDS) win.removeEventListener(type, ended, true);
      end?.(e);
    }
    handle.addEventListener("pointermove", moved);
    for (const type of ENDS) win.addEventListener(type, ended, true);
    try { handle.setPointerCapture?.(id); } catch { /* a synthetic or already released pointer */ }
    return () => finish(null);
  }
  return Object.freeze({follow});
})();
