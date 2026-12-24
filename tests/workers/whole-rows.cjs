"use strict";
// Whole-row expressions in the files the workers' board mirrors run. A row of a packed board
// (app/kernel/model/packed-board.js) has its fields on its prototype, so {...row}, Object.keys, values,
// entries, hasOwn, getOwnPropertyNames or assign, Reflect.ownKeys, JSON.stringify, structuredClone,
// for (key in row) and "key" in row all answer as if it were empty, and an object made on it (Object.create(row),
// {__proto__: row}) throws at the first field read through it. Running a mirror with its rows guarded
// (tests/support/packed-mirror.cjs) refuses most of them where a test goes; this counts them in the source,
// for the paths no test reaches: every such expression whose operand is named as a row is (ROW, or an element
// of an items list), per file, against whole-rows.json. ROW is every name that held a packed row when the design
// worker's requests ran on the census board (tests/support/census-board.cjs), short ones too, and a few that
// the files use for rows elsewhere. The counts are exact, both ways:
//   a count that rose    pass the row through WafflePackedBoard.plain(row), or test a key with has(row, key).
//                        When the operand is never a mirrored board's row, raise the count and say why.
//   a count that fell    lower it (node tests/workers/whole-rows.cjs --update lowers counts, never raises one).
// whole-rows.json: {mirrors: {design: "packed", ...}, files: {file: {count, why}}}. The design rule worker's
// files are counted before its mirror is packed, so that step starts from a known number.
// Node: node tests/workers/whole-rows.cjs [--update] [--list]
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {execFileSync} = require("node:child_process");
const {scan, appScripts} = require("../support/app-scripts.cjs");

const ROW = /^(?:item|i|it|row|part|track|via|pad|polygon|region|graphic|was|before|now|after|old|previous|current|live|source|next|p|v|o|a|b|g|x|tr|bp|rec|src|first|object|parent|copy)$/;
const OWN = new Set(["keys", "values", "entries", "hasOwn", "getOwnPropertyNames", "getOwnPropertyDescriptors", "assign", "create"]);
const OPEN = {"(": ")", "[": "]", "{": "}"};

// [{line, what}] of one script.
function wholeRows(src) {
  const tok = scan(src), P = (k, v) => tok[k]?.t === "p" && tok[k].v === v, I = (k, v) => tok[k]?.t === "id" && (v === undefined || tok[k].v === v), out = [];
  // The operand from token k: a, a.b.c or a.items[...], ended by , ) } ] or ;. Its last name, or null.
  function operand(k) {
    let name = null;
    for (;; k++) {
      if (I(k)) name = tok[k].v;
      else if (P(k, ".") || P(k, "?.")) continue;
      else if (P(k, "[")) {
        let depth = 0;
        do { if (tok[k].t === "p") depth += tok[k].v in OPEN ? 1 : Object.values(OPEN).includes(tok[k].v) ? -1 : 0; k++; } while (depth && k < tok.length);
        k--;
        name = name === "items" ? "item" : null;
      } else break;
    }
    return name !== null && (tok[k]?.t !== "p" || [",", ")", "}", "]", ";"].includes(tok[k].v)) ? name : null;
  }
  const found = (k, what, at) => { const name = operand(at); if (name && ROW.test(name)) out.push({line: tok[k].line, what: what + " " + name}); };
  const stack = [];
  for (let k = 0; k < tok.length; k++) {
    if (tok[k].t === "p") {
      if (tok[k].v in OPEN) stack.push(tok[k].v);
      else if (Object.values(OPEN).includes(tok[k].v)) stack.pop();
      if (tok[k].v === "..." && stack.at(-1) === "{") { if (P(k + 2, "}") && P(k + 3, "=")) found(k, "...rest of", k + 4); else found(k, "{...}", k + 1); }
    } else if (I(k, "Object") && P(k + 1, ".") && OWN.has(tok[k + 2]?.v) && P(k + 3, "(")) {
      found(k, "Object." + tok[k + 2].v, k + 4);
      if (tok[k + 2].v === "assign" && P(k + 4, "{") && P(k + 5, "}") && P(k + 6, ",")) found(k, "Object.assign", k + 7);
    } else if (I(k, "Reflect") && P(k + 1, ".") && I(k + 2, "ownKeys") && P(k + 3, "(")) found(k, "Reflect.ownKeys", k + 4);
    else if (I(k, "JSON") && P(k + 1, ".") && I(k + 2, "stringify") && P(k + 3, "(")) found(k, "JSON.stringify", k + 4);
    else if (I(k, "structuredClone") && P(k + 1, "(")) found(k, "structuredClone", k + 2);
    else if (I(k, "hasOwnProperty") && P(k + 1, ".") && I(k + 2, "call") && P(k + 3, "(")) found(k, "hasOwnProperty.call", k + 4);
    else if (I(k, "in")) found(k, "in", k + 1);
    else if (I(k, "__proto__") && P(k + 1, ":")) found(k, "__proto__", k + 2);
  }
  return out;
}
{
  const of = src => wholeRows(src).map(x => x.what);
  assert.deepEqual(of("f({...item, x: 1}); g([...item]); h(...item); ({a, ...row}); ({...record.item}); ({...doc.items[k + f(1)]}); ({...options});"),
    ["{...} item", "{...} row", "{...} item", "{...} item"]);
  assert.deepEqual(of('Object.keys(item); Object.assign({}, row); Object.assign(row, o); Object.keys(item.parameters); JSON.stringify(i, null); structuredClone(part); for (const k in track) {} "x" in via; own.hasOwnProperty.call(pad, k); Reflect.ownKeys(was)'),
    ["Object.keys item", "Object.assign row", "Object.assign row", "JSON.stringify i", "structuredClone part", "in track", "in via", "hasOwnProperty.call pad", "Reflect.ownKeys was"]);
  assert.deepEqual(of("const {x, ...rest} = item; const {...o} = options; ({x, ...p}); f({y, ...p} = a)"), ["...rest of item", "{...} p", "...rest of a"]);
  assert.deepEqual(of("Object.create(item); Object.assign(Object.create(part), {text}); ({__proto__: row, x}); ({__proto__: null}); Object.create(plain(item)); ({__proto__: plain(item)})"),
    ["Object.create item", "Object.create part", "__proto__ row"]);
  assert.deepEqual(of("// {...item}\nplain(item); Object.keys(plain(item)); ({...plain(item)}); item + 1 in y"), []);
}

const BASELINE = path.join(__dirname, "whole-rows.json"), root = path.join(__dirname, "../.."), {source} = appScripts();
const lists = JSON.parse(execFileSync("python3", ["-B", "-c",
  "import json, runpy, sys; sys.path.insert(0, 'scripts'); b = runpy.run_path('scripts/bundle-worker.py'); print(json.dumps({'design': b['design_files']() + ['shell/loader-workers/design-worker.js'], 'refill': b['refill_files'](), 'design rules': b['drc_files']()}))"], {cwd: root, encoding: "utf8"}));
const files = [...new Set(Object.values(lists).flat())].filter(f => !f.includes("/vendor/")).sort(), found = new Map(files.map(f => [f, wholeRows(source(f))]).filter(([, list]) => list.length));
if (process.argv.includes("--list")) for (const [f, list] of found) for (const x of list) console.log(f + ":" + x.line + ": " + x.what);
// Readers of rows ask the module without asking whether it is there: whoever lists model.js lists it before.
const hosts = [["index.html", fs.readFileSync(path.join(root, "app/index.html"), "utf8")], ...files.concat("packages/fab-outputs/release-worker-modules.js", "packages/history-diff-merge/diff-worker.js", "packages/library/library-scan-worker.js", "packages/pcb-routing/route-suggest-worker.js").map(f => [f, source(f)])]
  .filter(([, text]) => /^(?!.*\brequire\().*kernel\/model\/model\.js"/m.test(text));
assert.equal(hosts.length, 6);
for (const [f, text] of hosts) { const at = text.indexOf("kernel/model/packed-board.js"); assert.ok(at >= 0 && at < text.indexOf("kernel/model/model.js\""), f + " loads model.js without packed-board.js before it"); }
for (const [name, list] of Object.entries(lists)) assert.ok(list.includes("kernel/model/packed-board.js") && list.indexOf("kernel/model/packed-board.js") < list.indexOf("kernel/model/model.js"), name + " loads the module");
require("../../app/translator-worker-modules.js");
for (const [name, list] of Object.entries(WaffleTranslatorWorkerModules)) assert.ok(!list.some(f => f.endsWith("/pcb-text.js")) || list.includes("kernel/model/packed-board.js"), name + " loads pcb-text.js without packed-board.js");
const known = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
assert.deepEqual(Object.keys(known.mirrors), Object.keys(lists), "the workers that mirror a board");
const over = [], fallen = [];
for (const f of new Set([...found.keys(), ...Object.keys(known.files)])) {
  const list = found.get(f) || [], count = known.files[f]?.count ?? 0;
  if (list.length > count) over.push("app/" + f + ": " + list.length + " whole-row expressions, " + count + " known, at " + list.map(x => x.line + " (" + x.what + ")").join(", "));
  else if (list.length < count) { fallen.push(f + " " + count + " -> " + list.length); if (list.length) known.files[f].count = list.length; else delete known.files[f]; }
}
assert.deepEqual(over, [], "\n" + over.join("\n") + "\nA packed row reads as empty there: pass it through WafflePackedBoard.plain(row), or test a key with has(row, key). " +
  "If it is never a mirrored board's row, raise the count in tests/workers/whole-rows.json and say why.\n");
for (const [f, {why}] of Object.entries(known.files)) assert.ok(why, f + ": say why its whole-row expressions are safe");
if (fallen.length && process.argv.includes("--update")) fs.writeFileSync(BASELINE, JSON.stringify(known, null, 1) + "\n");
else assert.deepEqual(fallen, [], "\nLower these counts (--update): " + fallen.join(", "));
const total = names => names.reduce((n, f) => n + (found.get(f)?.length || 0), 0);
console.log("whole rows: " + Object.entries(lists).map(([name, list]) => name + " " + total(list) + " in " + list.length + " files (" + known.mirrors[name] + ")").join("; "));
