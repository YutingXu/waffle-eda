"use strict";

// A pointer drag on a handle (a splitter, sash, grip, title bar or swipe divider) ends when its
// capture ends: a release, a cancel, or the capture lost to another element. Of a release outside the
// window the page may hear nothing: the first move with no button held then cancels the press (not in
// WebKit, see below), for these drags and for every canvas that follows the pointer itself, and so does
// the next press. A handle removed mid-drag (Escape closed its panel or dialog) hears none of them:
// Chromium sends the lost capture to the document and the release to whatever is under the pointer. So
// the end is heard on the window, before anything below can stop it, and a drag that keeps state outside
// its handle (a body class, a module variable, a saved size) never outlives it. docs/design-system.md › Layers.
//
// follow(handle, down, {move, end}) captures down's pointer on handle, calls move(e) for each move of
// that pointer and end(e) once, where e.type says how it ended ("pointerup" commits; e is null when
// the returned stop() ended it). ended(down, end, win) only hears how a press ends, for one whose pointer another holds
// (the canvas holds its own). Loaded eagerly: the editor's own sashes use it.
globalThis.WafflePointerDrag = (() => {
  const G = globalThis;
  const ENDS = ["pointerup", "pointercancel", "lostpointercapture", "pointerdown"];
  // The press that is held in each window. Its element gets the pointercancel the browser did not send.
  // Not in WebKit: on the Mac its events carry the buttons as they are when it makes the event, not when the pointer moved.
  // The last move of a quick drag then says none, and so does every move of a finger that macOS turns into a mouse. The
  // window system sends the release to the view that was pressed, also outside the window.
  const ua = G.navigator?.userAgent || "", liveButtons = /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua);
  G.WaffleHostDocuments.onDocument(({type, win}) => {
    if (type !== "attach" || liveButtons) return;
    let held = null;
    win.addEventListener("pointerdown", e => { if (e.isTrusted) held = {id:e.pointerId, target:e.composedPath()[0]}; }, true);
    for (const type of ["pointerup", "pointercancel"]) win.addEventListener(type, e => { if (e.pointerId === held?.id) held = null; }, true);
    win.addEventListener("pointermove", e => {
      if (!e.isTrusted || e.buttons || e.pointerId !== held?.id) return;
      const {pointerId, pointerType, isPrimary, clientX, clientY} = e, target = held.target.isConnected ? held.target : win.document;
      held = null;
      target.dispatchEvent(new win.PointerEvent("pointercancel", {bubbles:true, composed:true, pointerId, pointerType, isPrimary, clientX, clientY}));
    }, true);
  });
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
