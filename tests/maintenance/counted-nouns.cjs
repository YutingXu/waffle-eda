"use strict";
// Counted nouns: a number joined to a fixed plural ("1 pins"). Counted here, in app/, extensions/ and mcp/ scripts:
//   n + " pins", `${n} pins`, n + (a ? " pins" : " pads") and a message "{count} pins", with n a count by its name,
//   its .length or .size, a member named like a result (r.placed, s.records), or a number assigned to it in the file
//   (= 0, = x || 0).
// Counted too: a pattern that reads such a text back and knows the plural only (/\d+ pins/, not /\d+ pins?/).
// Not counted: a statement (or the if around it) that compares the same n with 1 or says it is over a limit
// (unless the text is in the other branch of a ? :),
// a message with a _one or .one partner, a constant (MAX_SETS, 12), a name with no such sign of a number, and
// NEVER_ONE below.
// Way out: WaffleI18n.plural(n, "pin"), guarded with English beside it where MCP or a worker runs the script without
// the shim, or a _one and _other pair of messages.
// An extension runs in the sandbox, where WaffleI18n is not promised: there, compare n with 1.
// Known cases are in counted-nouns-baseline.json, which may only shrink (tests/support/ratchet.cjs): counts that
// cannot be 1 (a group of two or more), logs and MCP texts. Node only: the JavaScriptCore shim cannot list folders.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {appScripts, scan, structure} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

// Units and limits that read right as they are.
const NEVER_ONE = {
  "ms": "a unit symbol", "ps": "a unit symbol", "fps": "a unit symbol",
  "gs": "a PDF operator",
  "copper layers": "a board has at least two (stackup.js)",
};
const COUNT = /^(?:n|num|qty|quantity)$|^total|(?:count|total)$/i, LIMIT = /^(?:[A-Z][A-Z\d_]+|L|limits?)$/;
const RESULT = /(?:ed|done|[a-hj-rtv-z]s)$/; // a member only: a plain name in -ed or -s is as often a word
const WRAPPER = /^(?:String|Number|number|num|fmt|format|toLocaleString|toString)$/;
// Words that end the noun's phrase, and words in -s that are not plural nouns.
const BREAK = /^(?:of|the|a|an|in|to|from|with|and|or|on|at|for|by|that|are|were|have|not|per|is|was|has|does|its|as|always|no|mm|vs|canvas|needs|appears|applies|belongs|declares|extends|requires|returns|takes|overlaps)$/;
const phrase = text => { // "copper layers" from " copper layers, …", or null
  const words = /^ ?((?:\.?[\w+-]+(?:\.\w+)*(?:\((?:s|es)\))?(?: |$|(?=\W))){1,4})/.exec(text)?.[1].trim().split(" ") || [];
  for (let k = 0; k < words.length && !BREAK.test(words[k]); k++)
    if (/\((?:s|es)\)$/.test(words[k]) || /^[A-Za-z-]*[a-hj-rtv-z]s$/.test(words[k])) return words.slice(0, k + 1).join(" ");
    else if (/[^\w-]$/.test(words[k])) return null;
  return null;
};

// The cases in one script: [{line, text}].
function joins(src) {
  const tok = scan(src), S = structure(tok), {P, I, match, up} = S, out = [];
  const strings = new Set(tok.filter(t => t.t === "str").map(t => t.v)), numbers = new Set();
  const bodies = new Set(S.fns.filter(f => P(f.e, "}")).map(f => match[f.e]));
  const size = k => I(k) && /^(?:length|size)$/.test(tok[k].v) && /^\??\.$/.test(tok[k - 1]?.v);
  tok.forEach((t, k) => {
    if (t.t !== "id") return;
    if (P(k + 1, "++") || P(k - 1, "++")) numbers.add(t.v);
    else if (P(k + 1, "=") || P(k + 1, ":")) {
      const e = S.exprEnd(k + 2);
      if (tok[e]?.t === "num" && (e === k + 2 || P(e - 1, "||") || P(e - 1, "??")) || size(e)) numbers.add(t.v);
    }
  });
  const start = k => { // the first token of the operand that ends at k
    if (P(k, ")") || P(k, "]")) { k = match[k]; return I(k - 1) || P(k - 1, ")") || P(k - 1, "]") ? start(k - 1) : P(k - 1, "?.") ? start(k - 2) : k; }
    return P(k - 1, ".") || P(k - 1, "?.") ? start(k - 2) : k;
  };
  const text = (a, b) => tok.slice(a, b + 1).map(t => t.v === "?." ? "." : t.v).join(" ");
  const counted = (a, b, noun) => { // the count in tokens a..b as [a, b], or null
    if (P(b, ")")) {
      const o = match[b];
      if (I(o - 1) && WRAPPER.test(tok[o - 1].v)) return P(o - 2, ".") && o === b - 1 ? counted(a, o - 3, noun) : counted(o + 1, b - 1, noun);
      if (I(o - 1)) return P(o - 2, ".") && I(o - 3, "Math") || /count$/i.test(tok[o - 1].v) ? [a, b] : null;
      for (let j = o + 1; j < b; j++) if (tok[j].t === "str" || tok[j].t === "tmpl") return null;
      if (P(b - 2, "+") && b - o === 4) return null; // (k + 1) is a position
      return tok[b - 1].t === "num" || P(b - 2, "-") || size(b - 1) || counted(start(b - 1), b - 1, noun) ? [a, b] : null;
    }
    if (size(b)) return [a, b];
    const v = tok[b].v;
    if (!I(b) || /^(?:name|letter)$/.test(v) || tok.slice(a, b + 1).some(t => LIMIT.test(t.v))) return null;
    return COUNT.test(v) || b > a && RESULT.test(v) || numbers.has(v) || noun.split(/[ (]/).some(w => w.replace(/s$/, "") === v.replace(/s$/, "")) ? [a, b] : null;
  };
  // Whether the comparison at that offset in the text of the tokens from a on is the test of a ? : whose : is before k.
  const otherwise = (a, offset, k) => {
    let q = a;
    for (let at = 1; at < offset; q++) at += text(q, q).length + 1;
    while (q < k && !(tok[q].t === "p" && /^[?:,;)\]}]$/.test(tok[q].v))) q = Math.max(q, match[q]) + 1;
    if (!P(q, "?")) return false;
    for (let open = 1; ++q < k;) {
      if (P(q, "?")) open++;
      else if (P(q, ":") && !--open) return true;
      q = Math.max(q, match[q]);
    }
    return false;
  };
  // Whether the statement up to token k, or one around it in the same function, compares the count with 1
  // or says it is over a limit: (r.pins || 0) also as r.pins, and (a - b) as a - b.
  const singular = (k, [a, b]) => {
    const n = " " + (P(a, "(") && match[a] === b ? text(a + 1, b - 1).replace(/ (?:\|\||\?\?) 0$/, "") : text(a, b)) + " ";
    for (let j = k - 1, end = j; j >= 0; end = --j) {
      for (; j >= 0 && !bodies.has(j) && (I(j + 1, "else") || !P(j, ";") && !(P(j, "}") && I(j + 1))); j--) if (match[j] >= 0 && match[j] < j) j = match[j];
      const said = " " + text(j + 1, end) + " ";
      for (let i = said.indexOf(n); i >= 0; i = said.indexOf(n, i + 1)) {
        const rest = said.slice(i + n.length);
        if (/^(?:[!=]==? 1|<= 1|< 2) /.test(rest)) return true;
        if (/^(?:> (?:[1-9]\d*|[A-Z][A-Z\d_]+|L|\w*[lL]imits?)|>= (?:[2-9]|\d\d+)) /.test(rest) && !otherwise(j + 1, i + n.length, k)) return true;
      }
      if (j >= 0 && !bodies.has(j)) j = up[j];
      if (bodies.has(j)) return false;
    }
    return false;
  };
  tok.forEach((t, k) => {
    let j = k - 1, said = t.v;
    if (t.t === "re") for (const m of t.v.matchAll(/\\d\+\)?(?=( [^?|()\\]+)(.?))/g)) {
      const noun = phrase(m[1]);
      if (noun && !(noun in NEVER_ONE) && !(m[2] === "?" && m[1].endsWith(noun))) out.push({line: t.line, text: m[0] + " " + noun});
    }
    if (t.t === "tmpl" && src[t.i] === "}") said = /^[^`$]*/.exec(src.slice(t.i + 1))[0];
    else if (t.t === "str") {
      for (const m of t.v.matchAll(/\{(\w+)\}(?= )/g)) {
        const noun = phrase(t.v.slice(m.index + m[0].length)), key = tok[k - 2]?.v;
        if (!noun || noun in NEVER_ONE || !(COUNT.test(m[1]) || noun.split(" ").includes(m[1]))) continue;
        const base = P(k - 1, ":") && key.replace(/[._](?:other|many|n)$/, "");
        if (base && (strings.has(base + "_one") || strings.has(base + ".one")) || /_one$/.test(key)) continue;
        out.push({line: t.line, text: m[0] + " " + noun});
      }
      if ((P(j, "?") || P(j, ":")) && P(up[k], "(")) j = up[k] - 1;
      if (!P(j, "+")) return;
      if (tok[j - 1]?.t === "str" && tok[j - 1].v === " " && P(j - 2, "+")) { j -= 2; said = " " + said; }
      j--;
    } else return;
    const noun = said[0] === " " && phrase(said), n = noun && !(noun in NEVER_ONE) && counted(start(j), j, noun);
    if (n && !singular(k, n)) out.push({line: t.line, text: text(...n).replace(/ /g, "") + " " + noun});
  });
  return out;
}
const of = src => joins(src).map(c => c.text);
assert.deepEqual(of('a.textContent = pins.length + " pins"; b(`${doc.items.length} open pads, ${r.count} vias`); c("Placed " + made.length + " pins.");'),
  ["pins.length pins", "doc.items.length open pads", "r.count vias", "made.length pins"]);
assert.deepEqual(of('let moved = 0; say(moved + " locked parts"); say((r.nets || []).length + " net(s)"); say(moved + " short .HOLES line(s) were"); say(s.layers + " layers"); say(n + " " + (all ? "nets" : "parts"));'),
  ["moved locked parts", "(r.nets||[]).length net(s)", "moved short .HOLES line(s)", "s.layers layers", "n nets", "n parts"]);
assert.deepEqual(of('say("Place " + s.placed + " vias"); say(stats.records + " test points"); say(`${v.done} iterations`); const hits = m.get(k) || 0; say(hits + " violations");'),
  ["s.placed vias", "stats.records test points", "v.done iterations", "hits violations"]);
assert.deepEqual(of('define({"a.row": "{count} rows", "a.net_one": "{count} net", "a.net_other": "{count} nets", "a.name": "{name} has pins"});'), ["{count} rows"]);
assert.deepEqual(of('say(n === 1 ? "1 pin" : n + " pins"); if (v.length > 1) { const k = 0; say(v.length + " nets"); } if (n === 1) one(); else say(n + " pins");'), []);
assert.deepEqual(of('say(v.length + " net" + (v.length === 1 ? "" : "s") + ", " + r.length + " rules"); if (n > 1) on(() => { say(n + " pins"); });'), ["r.length rules", "n pins"]);
assert.deepEqual(of('say((r.pins || 0) + (r.pins === 1 ? " pin" : " pins")); say((a.length - b) + (a.length - b === 1 ? " more" : " more pins")); say((a.nets || 0) + " nets"); if (n > MAX) fail(n + " pins"); if (n > LIMITS.pins) fail(n + " pins"); if (n > min) say(n + " pins");'), ["(a.nets||0) nets", "n pins"]);
assert.deepEqual(of('say(name + " pins"); say(MAX_SETS + " sets"); say(C.LIMITS.authors + " editors"); say(part.ref + " pins"); say(12 + " pins"); say(n + " of the pins"); say(n + " ms"); say(plural(n, "pin")); say((k + 1) + " pins");'), []);

assert.deepEqual(of('say(v.length > 48 ? v.length + " pins" : v); say(v.length > 48 ? "" : v.length + " nets"); say((v.length > 48 ? a : b) + v.length + " pads");'), ["v.length nets", "v.length pads"]);
assert.deepEqual(of('a = /^Placed \\d+ pins|(\\d+ nets)/.test(s); b = /^Placed \\d+ pins?|(\\d+ nets?)|\\d+ of the pins/.test(s);'), ["\\d+ pins", "\\d+ nets"]);

const {files, source} = appScripts(), repo = path.join(__dirname, "../.."), found = new Map();
const listed = dir => fs.readdirSync(path.join(repo, dir), {recursive: true}).map(f => dir + "/" + f.split(path.sep).join("/")).filter(f => /\.c?js$/.test(f)).sort();
const scripts = [...files.map(f => ["app/" + f, source(f)]),
  ...[...listed("extensions"), ...listed("mcp")].map(f => [f, fs.readFileSync(path.join(repo, f), "utf8")])]
  .filter(([, src]) => !/^(?:"use strict";\s*)?\/\/ Generated by /.test(src)); // a bundle repeats its sources
for (const [f, src] of scripts) { const cases = joins(src); if (cases.length) found.set(f, cases); }

const counts = new Map([...found].map(([f, cases]) => [f, cases.length]));
const {over, fallen} = settle(path.join(__dirname, "counted-nouns-baseline.json"), counts, process.argv.includes("--update"));
const problems = over.map(({key, n, known}) => key + ": fixed plurals after a number: " + n + ", baseline " + known + ", at lines " +
  found.get(key).map(c => c.line + " (" + c.text + ")").join(", ") + ". Use WaffleI18n.plural(n, \"pin\"), or a _one and _other pair of messages; a pattern reads both (pins?).");
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen, "tests/maintenance/counted-nouns.cjs"));
console.log("counted nouns: fixed plurals after a number: " + [...counts.values()].reduce((a, n) => a + n, 0) + ", in " + counts.size + " of " + scripts.length + " scripts (baseline)");
