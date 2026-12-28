"use strict";
// The one notice of the background work that has failed (WaffleFaults): what stopped, in plain words, and Try Again.
// Loaded with the first failure, it follows them from then on: with nothing failed it goes. Dismissed, it comes back with
// the next failure. An undo is a Try Again too: it may take back the edit that the work could not stand.
globalThis.WaffleFaultNotice = (() => {
  const G = globalThis, F = G.WaffleFaults;
  const t = G.WaffleI18n.define({
    "faults.several": "Some background work stopped.",
    "faults.text": "What it showed may be out of date. Your design is not affected.",
    "faults.dismiss": "Dismiss",
    "faults.retry": "Try Again"
  });
  let shown = null, of = "", dismissed = new Set();
  const named = ({key, id}) => key + " " + id;
  function retry() {
    const failed = F.failed();
    if (!failed.length) return;
    for (const key of new Set(failed.map(s => s.key))) F.retry(key);
    // The checks that read what failed have an old answer, or none.
    G.WaffleFollow.replan();
  }
  function show() {
    const failed = F.failed(), K = G.WaffleUIKit;
    dismissed = new Set(failed.map(named).filter(name => dismissed.has(name)));
    const now = failed.map(named).join();
    if (shown?.isConnected && now === of && !dismissed.size) return;
    const old = shown; shown = null; of = now;
    if (failed.every(s => dismissed.has(named(s)))) { G.WaffleToast.notice(null, old); return; }
    const says = [...new Set(failed.map(s => s.says))], one = says.length === 1;
    shown = K.notice({tone: "warning", floating: true, live: true, title: one ? says[0] : t("faults.several"),
      text: t("faults.text"), items: one ? [] : says, actions: [
        K.button(t("faults.dismiss"), {size: "sm", run: () => { dismissed = new Set(F.failed().map(named)); show(); }}),
        K.button(t("faults.retry"), {size: "sm", variant: "primary", run: retry})]});
    shown.classList.add("fault-notice");
    G.WaffleToast.notice(shown, old);
  }
  F.on(show);
  G.WaffleNavHost.on("change", detail => { if (detail?.source === "undo") retry(); });
  return Object.freeze({show});
})();
