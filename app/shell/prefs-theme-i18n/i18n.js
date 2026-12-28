"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// WaffleI18n shim: English, {name} only. Lazy i18n-core.js replaces it (docs/translating.md).
globalThis.WaffleI18n = (() => {
  const g = globalThis, en = {}, sc = [], REAL = ""; // i18n-extract: non-English locale ids
  const api = {t: (k, a) => (en[k] ?? k).replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s), text: s => s, locale: () => "en",
    plural: (n, one, many = one + "s") => n + " " + (n === 1 ? one : many),
    define(o) { for (const k in o) en[k] ??= o[k]; return (k, a) => g.WaffleI18n.t(k, a); }, english: () => ({...en}),
    scope(s, n) { sc.push({selector: s, namespaces: [].concat(n || [])}); }, scopes: () => sc.slice(),
    setLocale: c => g.WaffleLazy.need("WaffleI18nCore").then(I => I.setLocale(c))};
  let p = "system"; try { p = g.WafflePref.get("general.language", p); } catch {}
  const b = s => s.split("-")[0].toLowerCase();
  if (p != "system" ? p != "en" : (g.navigator?.languages || []).some(l => REAL.split(" ").includes(b(l))))
    g.addEventListener?.("DOMContentLoaded", () => api.setLocale(p).catch(e => console.warn(e)));
  if (!WaffleKernelHost.get("i18n")?.core) WaffleKernelHost.provide("i18n", api);
  return api;
})();
