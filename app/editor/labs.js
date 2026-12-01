"use strict";
// Butter feature checks and design-query helpers backed by WafflePrefs.
globalThis.WaffleLabs = (() => {
  let preferences;
  const butterEnabled = feature => typeof feature === "string" &&
    (preferences ?? globalThis.WafflePref)?.get("butter." + feature) === true;
  const designQueryIntent = source => butterEnabled("query") ?
    /^\s*([a-z]+)\s+(?:where\b|in\s+(?:class|net|component|componentclass|pair|pairclass|differentialpair|differentialpairclass|signal|tag|xsignal|xsignalclass|room|polygon|pad|sheet)\b|on\s+layer\b|near\b)/i.exec(source)?.[1].toLowerCase() : undefined;
  async function designQueryService(source) {
    const kind = designQueryIntent(source);
    if (!kind) return null;
    const service = globalThis.WaffleQueryService ?? await globalThis.WaffleLazy?.need("WaffleQueryService");
    return butterEnabled("query") && globalThis.WaffleDesignQueryParser?.kinds.has(kind) ? service : null;
  }
  function bind(prefs) {
    preferences = prefs;
    return () => {};
  }
  return Object.freeze({butterEnabled, designQueryIntent, designQueryService, bind});
})();
