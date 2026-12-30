"use strict";
// WaffleDRCLive: the design rule check in the editor, as the page side of the DRC engine (WaffleChecks.engine): its
// part of Check Design, its state for the status line and Problems, going to a violation, and its preference.
// Loaded with checks.js, before the check itself: online checking and the markers are drc-view.js. Never headless.
globalThis.WaffleDRCLive = (() => {
  const G = globalThis, K = G.WaffleChecks, V = () => G.WaffleDRCView;
  const t = G.WaffleI18n.define({
    "checks.pref.layout": "Layout checks",
    "checks.pref.courtyard": "Report footprints without a courtyard",
    "checks.pref.courtyard_help": "Off by default: Altium does not check this, and many imported footprints have no courtyard."
  });

  // Checks that online checking leaves out, or follows only in part, are settled by a batch run alone.
  function covers(doc, check) {
    if (check?.netWide || check && V()?.batchAlone?.(doc, check.id.replace(/^layout\./, ""))) return !!K.meta(doc, "drc-net")?.batch;
    const online = K.meta(doc, "drc");
    return !!online && !online.pending;
  }
  // The marker is pinned, not the objects selected, and the inspector opens beside it once the camera is there.
  function go(h, {raw}) {
    const current = G.WaffleProjectSession.capture(h, {document: true, revision: true});
    G.WaffleLazy.need("WaffleDRCMarkers").then(() => {
      if (!current()) return;
      G.WaffleDRCMarkers.zoom(h, raw);
      K.inspect(h, raw);
    }, e => { if (current()) h.info(e.message); });
    V().focus(raw);
  }
  // Its part of Check Design: a batch check of the board in view, which online checking is seeded from.
  async function check(ctx, board) {
    try {
      await G.WaffleLazy.need(["WaffleDRCView", "WaffleDRC"]);
      if (!ctx.isCurrent()) return;
      const result = await V().run({focusMoved: ctx.focusMoved});
      if (!ctx.isCurrent()) return;
      if (result === null || result?.complete === false || K.meta(board?.id, "drc")?.unavailable) return {unavailable: true};
    } catch (e) { if (ctx.isCurrent()) { ctx.info?.(e.message); return {unavailable: true}; } }
  }

  K.engine({id: "drc", domain: "layout", check, covers, go,
    status: () => V()?.status?.() || null,
    unchecked: () => V()?.unchecked?.() || null,
    follows: d => d.kind === "pcb" && (V()?.enabled?.() ?? true),
    left: d => d.kind !== "pcb" || !G.WaffleRules || K.meta(d.id, "drc-net")?.batch ? [] : G.WaffleRules.onlyInBatch(d).map(type => G.WaffleRules.types[type].title),
    loading: () => !V() && G.WaffleLazy.pending("WaffleDRCView") || !!G.WaffleMessages?.drcPending?.(),
    navigable: docId => (V()?.violations?.(docId) || []).filter(v => v.type !== "unrouted" && (v.at || v.otherAt)),
    get text() { return G.WaffleDRC?.message; },
    preferences(c, api) {
      api.row(api.group(c, t("checks.pref.layout")), "checks.courtyard", t("checks.pref.courtyard"), t("checks.pref.courtyard_help"), {keywords: "missing courtyard footprint"});
    },
    // Missing Courtyard on or off: its findings join or leave the current results; nothing else is checked again.
    preference(key) { if (key === "checks.courtyard") V()?.retype?.("courtyard"); }});
  return Object.freeze({}); // (the loader knows by the global that this file ran)
})();
