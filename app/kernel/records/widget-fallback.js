"use strict";
// Portable widget fallback limits used by sheet records and extension manifests.
globalThis.WaffleWidgetFallback = (() => {
  const chars = 32768, hex64 = /^[a-f0-9]{64}$/, short = (x, n = 512) => typeof x === "string" && x.length <= n;
  const only = (x, ks) => !!x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).every(k => ks.includes(k));
  const withinBytes = (s, limit) => s.length <= limit && (s.length * 3 <= limit || new TextEncoder().encode(s).byteLength <= limit);
  function fallbackOK(x) {
    if (!x || typeof x !== "object" || Array.isArray(x)) return false;
    if (x.type === "text") return only(x, ["type", "text"]) && short(x.text, chars);
    if (x.type !== "image" || !short(x.alt, 2048) || !only(x, ["type", "assetRef", "assetId", "alt"])) return false;
    const ref = x.assetRef;
    return ref != null ? only(ref, ["sha256", "mediaType", "byteLength"]) && hex64.test(ref.sha256) && /^image\/(?:png|jpeg|webp|heic|heif|gif|svg\+xml)$/.test(ref.mediaType) && Number.isSafeInteger(ref.byteLength) && ref.byteLength > 0 && (!x.assetId || x.assetId === ref.sha256) : hex64.test(x.assetId);
  }
  return Object.freeze({chars, withinBytes, fallbackOK});
})();
