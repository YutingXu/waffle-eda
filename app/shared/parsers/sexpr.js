"use strict";
// WaffleSexpr parses S-expression text (.kicad_sch, .kicad_pcb and the other KiCad files) into
// nested arrays: (head a "b" (c)) -> ["head","a","b",["c"]]. Quoted strings and
// bare atoms both become strings; numbers are read on demand with num().
// Everything is written from the publicly documented file formats.
globalThis.WaffleSexpr = (() => {
  const CONFLICT = "The file has unresolved merge conflict markers (<<<<<<<). Resolve the merge, then import it again.";
  const MAX_DEPTH = 256, MAX_TEXT = 512 * 1024 * 1024, MAX_LISTS = 20000000;
  // The escapes KiCad's reader knows; any other backslash is itself.
  const ESCAPES = {'"': '"', "\\": "\\", a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v"}, CODE = /x[0-9a-fA-F]{1,2}|[0-7]{1,3}/y;
  // KiCad reads a line whose first character is # as a comment, and a # elsewhere as text.
  function startsLine(text, i) {
    while (i > 0) { const c = text.charCodeAt(--i); if (c === 10) return true; if (c > 32) return false; }
    return true;
  }
  // A part of a text keeps the whole text in memory. A longer word is a copy (engines copy the short ones).
  const own = word => word.length > 12 ? (" " + word).slice(1) : word;
  const FLAG_FAST_PTS = 1, FLAG_FAST_PCB = 2, FLAG_STRIP_BOM = 4;
  const UTF8_DECODER = new TextDecoder("utf-8", {ignoreBOM: true});
  const isU8 = v => ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === "[object Uint8Array]";
  const decodeUtf8 = bytes => UTF8_DECODER.decode(bytes).replace(/^\uFEFF/, "");
  let encoder = null;
  function hasLoneSurrogate(s) {
    if (!/[\uD800-\uDFFF]/.test(s)) return false;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next < 0xDC00 || next > 0xDFFF) return true;
        i++;
      } else if (c >= 0xDC00 && c <= 0xDFFF) return true;
    }
    return false;
  }
  function syntaxError(code, offset) {
    if (code === -10) return Error("The file is too large to import.");
    if (code === -11) return Error("The file nests lists too deeply (over " + MAX_DEPTH + " levels).");
    if (code === -12) return Error("The file has too many objects to import (over " + MAX_LISTS.toLocaleString("en") + " lists).");
    if (code === -13) return Error("Unbalanced ')' at character " + offset + ".");
    if (code === -14) return Error("The file ends too early, so part of it is missing. Copy it again, or save it again in KiCad.");
    if (code === -15) return Error(CONFLICT);
    return Error("This is not a KiCad file, or it is damaged. Check that it is the right file, or save it again in KiCad.");
  }
  function parse(input, opts) {
    const flags = (opts?.pts ? FLAG_FAST_PTS : 0) | (opts?.pcb ? FLAG_FAST_PCB : 0);
    const engine = globalThis.WaffleEngine, raw = isU8(input);
    if (engine?.kicadParse) {
      if (raw) {
        const fast = engine.kicadParse(input, flags | FLAG_STRIP_BOM);
        if (Array.isArray(fast)) return fast;
        if (fast && typeof fast.errorCode === "number") throw syntaxError(fast.errorCode, fast.offset);
      } else if (typeof input === "string" && (flags || input.length >= 16384)) {
        if (input.length > MAX_TEXT) throw syntaxError(-10, 0);
        if (!hasLoneSurrogate(input)) {
          const bytes = (encoder ||= new TextEncoder()).encode(input);
          if (bytes.byteLength <= MAX_TEXT) {
            const fast = engine.kicadParse(bytes, flags);
            if (Array.isArray(fast)) return fast;
            if (fast && typeof fast.errorCode === "number") throw syntaxError(fast.errorCode, fast.offset);
          }
        }
      }
    }
    return parseText(raw ? decodeUtf8(input) : input);
  }
  function parseText(text) {
    if (text.length > MAX_TEXT) throw syntaxError(-10, 0);
    // values: the members of every open list, each from its place in starts. A closed list is cut out of it at its
    // exact length. words: the last short word of each hash, so that a repeated one is one string.
    const n = text.length, values = [], starts = [], words = Array(16384).fill("");
    let i = 0, size = 0, lists = 0;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 40) {
        if (starts.length >= MAX_DEPTH) throw Error("The file nests lists too deeply (over " + MAX_DEPTH + " levels).");
        if (++lists > MAX_LISTS) throw Error("The file has too many objects to import (over " + MAX_LISTS.toLocaleString("en") + " lists).");
        starts.push(size); i++;
      }
      else if (c === 41) {
        if (!starts.length) throw Error("Unbalanced ')' at character " + i + ".");
        const start = starts.pop(), len = size - start;
        let list;
        if (len === 3) list = [values[start], values[start + 1], values[start + 2]];
        else if (len === 2) list = [values[start], values[start + 1]];
        else if (len === 4) list = [values[start], values[start + 1], values[start + 2], values[start + 3]];
        else { list = new Array(len); for (let k = 0; k < len; k++) list[k] = values[start + k]; }
        values[start] = list; size = start + 1; i++;
      }
      else if (c <= 32) i++;
      else if (c === 35 && startsLine(text, i)) { const next = text.indexOf("\n", i); i = next < 0 ? n : next + 1; }
      else if (c === 34) {
        let j = i + 1;
        while (j < n) { const d = text.charCodeAt(j); if (d === 34 || d === 92) break; j++; }
        if (j >= n) throw Error("The file ends too early, so part of it is missing. Copy it again, or save it again in KiCad.");
        if (text.charCodeAt(j) === 34) {
          values[size++] = own(text.slice(i + 1, j)); i = j + 1;
        } else {
          let s = text.slice(i + 1, j);
          for (;;) {
            if (j >= n) throw Error("The file ends too early, so part of it is missing. Copy it again, or save it again in KiCad.");
            const d = text.charCodeAt(j);
            if (d === 34) break;
            if (d === 92) {
              const e = text[++j];
              if (Object.hasOwn(ESCAPES, e)) { s += ESCAPES[e]; j++; continue; }
              CODE.lastIndex = j;
              const code = CODE.exec(text)?.[0];
              if (code) { s += String.fromCharCode(code[0] === "x" ? parseInt(code.slice(1), 16) : parseInt(code, 8) & 255); j += code.length; }
              else s += "\\";
              continue;
            }
            let k = j;
            while (k < n) { const x = text.charCodeAt(k); if (x === 34 || x === 92) break; k++; }
            s += text.slice(j, k); j = k;
          }
          values[size++] = own(s); i = j + 1;
        }
      } else {
        let j = i, hash = 0;
        while (j < n) { const x = text.charCodeAt(j); if (x <= 32 || x === 40 || x === 41) break; hash = Math.imul(hash, 31) + x | 0; j++; }
        const len = j - i, slot = (hash ^ hash >>> 14) & 16383;
        let word = words[slot];
        if (word.length !== len || word.charCodeAt(0) !== c || !text.startsWith(word, i)) {
          word = text.slice(i, j);
          if ((c === 60 || c === 62) && len === 7 && (word === "<<<<<<<" || word === ">>>>>>>")) throw Error(CONFLICT);
          if (len < 13) words[slot] = word;
          else word = own(word);
        }
        values[size++] = word; i = j;
      }
    }
    if (starts.length) throw Error("The file ends too early, so part of it is missing. Copy it again, or save it again in KiCad.");
    if (!Array.isArray(values[0]) || size !== 1) throw Error("This is not a KiCad file, or it is damaged. Check that it is the right file, or save it again in KiCad.");
    return values[0];
  }
  const isList = Array.isArray;
  function all(node, head) {
    if (!node) return [];
    const out = [];
    for (let i = 0; i < node.length; i++) { const x = node[i]; if (isList(x) && x[0] === head) out.push(x); }
    return out;
  }
  function one(node, head) {
    if (!node) return undefined;
    for (let i = 0; i < node.length; i++) { const x = node[i]; if (isList(x) && x[0] === head) return x; }
    return undefined;
  }
  const val = (node, head, i = 1) => one(node, head)?.[i];
  const num = (v, fallback = 0) => { const x = parseFloat(v); return Number.isFinite(x) ? x : fallback; };
  const xy = (node, head) => { const k = one(node, head); return k ? [num(k[1]), num(k[2])] : null; };
  // A flag written as a bare atom (KiCad 6–8: "hide"), an empty list (KiCad 6–7: "(remove_unused_layers)") or (word yes) (KiCad 8+).
  const flag = (node, word) => !!node && (node.includes(word) || (l => !!l && (l.length === 1 || l[1] === "yes"))(one(node, word)));
  // A KiCad schematic bitmap is centered on its anchor. PNG pHYs, when
  // present in pixels/meter, supplies the physical pixel pitch.
  function pngInfo(bytes) {
    if(!(bytes instanceof Uint8Array)||bytes.length<45||bytes.length>6000000)return null;
    if(![137,80,78,71,13,10,26,10].every((b,n)=>bytes[n]===b))return null;
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    let width=0,height=0,ppi=300;
    for(let p=8;p+12<=bytes.length;){
      const n=view.getUint32(p),type=String.fromCharCode(...bytes.subarray(p+4,p+8));
      if(n>bytes.length-p-12)return null;
      if(p===8){
        if(type!=="IHDR" || n!==13)return null;
        width=view.getUint32(p+8);height=view.getUint32(p+12);
        if(!width||!height||width>100000||height>100000||width*height>120000000)return null;
      }
      if(type==="pHYs" && n===9 && bytes[p+16]===1){
        const value=view.getUint32(p+8)*.0254;
        if(value>0 && value<=100000)ppi=value;
      }
      if(type==="IEND")return n===0?{width,height,ppi}:null;
      p+=n+12;
    }
    return null;
  }
  return {parse, all, one, val, num, xy, flag, pngInfo, CONFLICT};
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleSexpr;
