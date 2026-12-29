"use strict";
// Bounded incremental NDJSON (newline-delimited JSON) stream parser.
// Pure shared parser: knows nothing about designs, editors, or DOM.
globalThis.WaffleNDJSONStream = (() => {
  const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;

  function utf8Bytes(str) {
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if ((c & 0xfc00) === 0xd800 && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  }

  function create({maxLineBytes = DEFAULT_MAX_LINE_BYTES, onLine, onError} = {}) {
    const cap = Number.isFinite(maxLineBytes) && maxLineBytes >= 256 ? Math.floor(maxLineBytes) : DEFAULT_MAX_LINE_BYTES;
    const report = info => onError?.(info);
    let parts = [];
    let bytes = 0;
    let discarding = false;

    function reset() {
      parts = [];
      bytes = 0;
      discarding = false;
    }

    function append(piece) {
      if (!piece) return;
      bytes += utf8Bytes(piece);
      if (discarding) return;
      if (bytes > cap) {
        discarding = true;
        parts = [];
      } else {
        parts.push(piece);
      }
    }

    function finishLine() {
      if (discarding) {
        const overflow = bytes;
        reset();
        report({code: "line_too_long", bytes: overflow, limit: cap});
        return;
      }
      if (!parts.length) return;
      const raw = parts.length === 1 ? parts[0] : parts.join("");
      reset();
      const trimmed = raw.trim();
      if (!trimmed) return;
      try {
        const value = JSON.parse(trimmed);
        onLine?.(value, trimmed);
      } catch (error) {
        report({code: "invalid_json", line: trimmed.slice(0, 256), error});
      }
    }

    function push(chunk) {
      if (typeof chunk !== "string" || !chunk.length) return;
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf("\n", start);
        if (nl === -1) {
          append(chunk.slice(start));
          break;
        }
        const end = nl > start && chunk.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        append(chunk.slice(start, end));
        start = nl + 1;
        finishLine();
      }
    }

    return Object.freeze({push, flush: finishLine, reset});
  }

  return Object.freeze({create, DEFAULT_MAX_LINE_BYTES});
})();
