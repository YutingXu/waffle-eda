"use strict";
// The one notice of the background work that has failed (WaffleFaults): what stopped, in plain words, and Try Again.
// show() brings it up to date: with nothing failed it goes. Dismissed, it comes back with the next failure.
globalThis.WaffleFaultNotice = (() => {
  const G = globalThis, F = G.WaffleFaults;
  let shown = null, of = "", dismissed = new Set();
  function retry() {
    const failed = F.failed();
    for (const {key} of failed) F.retry(key);
    // The checks that read what failed have an old answer, or none.
    G.WaffleChecks?.scheduler.plan(undefined, {now: true});
  }
  function show() {
    const failed = F.failed(), K = G.WaffleUIKit;
    dismissed = new Set(failed.map(s => s.key).filter(key => dismissed.has(key)));
    const now = failed.map(s => s.key).join();
    if (shown?.isConnected && now === of && !dismissed.size) return;
    shown?.remove(); shown = null; of = now;
    if (failed.every(s => dismissed.has(s.key))) return;
    const says = [...new Set(failed.map(s => s.says))], one = says.length === 1;
    shown = K.notice({tone: "warning", floating: true, live: true, title: one ? says[0] : "Some background work stopped.",
      text: "What it showed may be out of date. Your design is not affected.", items: one ? [] : says, actions: [
        K.button("Dismiss", {size: "sm", run: () => { dismissed = new Set(F.failed().map(s => s.key)); show(); }}),
        K.button("Try Again", {size: "sm", variant: "primary", run: retry})]});
    shown.classList.add("fault-notice");
    document.body.append(shown);
  }
  F.on(({state}) => { if (state) show(); });
  return Object.freeze({show});
})();
