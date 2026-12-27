"use strict";
if (!globalThis.WaffleHoldings && typeof require === "function") require("../../kernel/holdings/holdings.js");
// The page's side of WaffleHoldings: its clock and its one timer.
//   hold(what) -> {used(), built(ms), end()}   as WaffleHoldings.hold. built() also looks at what is held: only now its
//                                              size is known
globalThis.WaffleHoldingsHost = (() => {
  const H = globalThis.WaffleHoldings, now = () => globalThis.performance.now();
  let timer = 0;
  function wait(ms) {
    if (timer || ms == null) return;
    timer = setTimeout(() => { timer = 0; look(); }, ms);
    timer.unref?.();   // never keeps a CLI process alive
  }
  const look = () => wait(H.look(now()));
  return Object.freeze({hold(what) {
    const key = H.hold(what, now());
    wait(H.WARM);
    return Object.freeze({
      used() { H.used(key, now()); wait(H.WARM); },
      built(ms) { H.built(key, ms); look(); },
      end() { H.end(key); }
    });
  }});
})();
