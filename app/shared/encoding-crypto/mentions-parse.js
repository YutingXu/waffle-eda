"use strict";
// Pure @mention token syntax shared by headless review comments (review-comments.js)
// and design-model mention completion (mentions.js).
globalThis.WaffleMentionsParse = (() => {
  const TRIGGER = /(^|[^\w@])@(?:"([^"\n\r]{0,80})|([\p{L}\p{N}._-]*))$/u;
  const MENTION = /(^|[^\w@])@(?:"([^"\n\r]{1,80})"|([\p{L}\p{N}][\p{L}\p{N}._-]{0,39}))/gu;
  const BARE_TOKEN = /^[\p{L}\p{N}](?:[\p{L}\p{N}._-]{0,38}[\p{L}\p{N}])?$/u;
  const cleanLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g, "").replace(/\s+/g, " ").trim();

  function formatMention(name) {
    const s = cleanLine(String(name ?? "").replace(/"/g, "")).slice(0, 80);
    if (!s) return "";
    return BARE_TOKEN.test(s) ? "@" + s : '@"' + s + '"';
  }

  function matchTrigger(before) {
    if (typeof before !== "string") return null;
    const m = TRIGGER.exec(before);
    if (!m) return null;
    return {query: m[2] ?? m[3] ?? "", length: m[0].length - m[1].length, quoted: m[2] != null};
  }

  function mentions(text) {
    const out = new Set();
    if (typeof text !== "string") return [];
    for (const m of text.matchAll(MENTION)) {
      const name = m[2] != null ? m[2].trim() : m[3].replace(/[._-]+$/, "");
      if (name) out.add(name);
    }
    return [...out];
  }

  function segments(text) {
    const s = typeof text === "string" ? text : "", out = [];
    let last = 0;
    for (const m of s.matchAll(MENTION)) {
      const name = m[2] != null ? m[2].trim() : m[3].replace(/[._-]+$/, "");
      if (!name) continue;
      const at = m.index + m[1].length;
      const token = m[2] != null ? m[0].slice(m[1].length) : "@" + name;
      if (at > last) out.push({text: s.slice(last, at)});
      out.push({text: token, mention: name});
      last = at + token.length;
    }
    if (last < s.length) out.push({text: s.slice(last)});
    return out;
  }

  return Object.freeze({TRIGGER, MENTION, BARE_TOKEN, cleanLine, formatMention, matchTrigger, mentions, segments});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleMentionsParse;
