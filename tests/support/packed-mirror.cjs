"use strict";
// The design worker (app/shell/loader-workers/design-worker.js) run in its own global under Node, and what
// its packed boards (app/kernel/model/packed-board.js) are checked with.
//   guard(G)      from then on every packed row of the global G throws on a whole-row expression ({...row},
//                 Object.keys and the rest, JSON.stringify, structuredClone), and its nested values and points
//                 cannot be written. Every test that runs a packed mirror calls it: a worker shipped without
//                 it would read such a row as an empty object. (for…in and "key" in row do not reach it:
//                 tests/workers/whole-rows.cjs counts those in the source.) A row with a symbol key, which the
//                 board would not keep, is refused as it is added. Every shape of row gets a table, as if all
//                 were common (make's many); a row is loose only where a caller asks for that.
//   prelude       the same as a script, run before a worker's own (playwright.cjs, browser-app-server.cjs)
//   worker({plain, many, historyLimit}) -> {G, open(project), edit(...), send, settle, ask(operation, args), errors, boards}
//                 the design worker, its boards packed or (plain) as they were before.
//                 many: the rows a shape needs for a table (packed-board.js make): 1, or "undefined", the shipped number
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const {appFile} = require("./app-source-paths.cjs");

// Runs inside G (by its source), so G's own Object is the one patched.
function guard(G = globalThis) {
  const {Object, Reflect} = G, {preventExtensions: prevent, defineProperty: define, isFrozen} = Object, {ownKeys} = Reflect;
  const is = v => G.WafflePackedBoard?.is(v) === true, frozenGetters = new G.WeakSet();
  const refuse = () => {
    const error = Error("A whole-row expression on a packed row: use WafflePackedBoard.plain(row), or has(row, key).");
    // Again outside the caller, whose catch must not hide it.
    G.setTimeout(() => { throw error; }, 0);
    throw error;
  };
  const freeze = v => { if (v !== null && typeof v === "object" && !isFrozen(v)) { Object.freeze(v); for (const k of ownKeys(v)) freeze(v[k]); } return v; };
  // The one call every view makes as it is built.
  Object.preventExtensions = v => {
    if (!is(v)) return prevent(v);
    const fields = Object.getPrototypeOf(v), points = Object.getOwnPropertyDescriptor(fields, "points");
    if (points && !frozenGetters.has(points.get)) {
      const get = function () { return freeze(points.get.call(this)); };
      frozenGetters.add(get);
      define(fields, "points", {...points, get});
    }
    freeze(Object.values(G.WafflePackedBoard.plain(v)));
    define(v, "whole row", {get: refuse, enumerable: true});
    return prevent(v);
  };
  for (const [owner, name] of [...["keys", "values", "entries", "getOwnPropertyNames", "getOwnPropertyDescriptors", "hasOwn"].map(n => [Object, n]), [Reflect, "ownKeys"]]) {
    const was = owner[name];
    owner[name] = (v, ...rest) => is(v) ? refuse() : was(v, ...rest);
  }
  let packed = G.WafflePackedBoard;
  const strict = P => {
    const {make} = P, {getOwnPropertySymbols: symbols} = Object;
    const checked = row => { if (!is(row) && symbols(row).length) throw Error("A packed row does not keep a symbol key: " + String(symbols(row)[0])); return row; };
    P.make = (many = 1) => { const b = make(many); return {...b, add: row => b.add(checked(row)), replace: (view, row) => b.replace(view, checked(row))}; };
    return P;
  };
  if (packed) strict(packed);
  define(G, "WafflePackedBoard", {configurable: true, enumerable: true, get: () => packed, set(P) { packed = strict(P); }});
  const own = Object.prototype.hasOwnProperty;
  define(Object.prototype, "hasOwnProperty", {configurable: true, writable: true, enumerable: false,
    value(k) { return is(this) ? refuse() : own.call(this, k); }});
}

// The packed module's interface over plain rows edited in place, as the mirror held them before.
const plainBoard = `globalThis.WafflePackedBoard = {
  make: () => ({
    add: row => row,
    replace(item, row) {
      const was = {...item};
      for (const key of Object.keys(item)) if (!Object.hasOwn(row, key)) delete item[key];
      Object.assign(item, row);
      return was;
    },
    release() {}
  }),
  is: () => false, has: (row, key) => Object.hasOwn(row, key), plain: row => row,
  pointCount: row => Array.isArray(row.points) ? row.points.length : 0
};`;

function worker({plain = false, many = 1, historyLimit, app = appFile, source = text => text} = {}) {
  const G = vm.createContext({console, setTimeout, clearTimeout, performance: {now: () => 0}, structuredClone, TextEncoder, TextDecoder, AbortController, URL, crypto: globalThis.crypto});
  G.globalThis = G; G.self = G;
  // A clock that stands still, so two workers' answers can be compared.
  vm.runInContext("globalThis.Date = class extends Date { constructor(...at) { super(...(at.length ? at : [0])); } static now() { return 0; } };", G);
  const home = app("design-worker.js"), replies = new Map(), errors = [], boards = [];
  const run = file => {
    const name = path.basename(file);
    if (plain && name === "packed-board.js") { vm.runInContext(plainBoard, G); return; }
    let text = fs.readFileSync(file, "utf8");
    if (name === "design-worker.js" && historyLimit) {
      if (!text.includes("historyLimit=8192")) throw Error("The design worker's history limit is written differently.");
      text = text.replace("historyLimit=8192", "historyLimit=" + historyLimit);
    }
    vm.runInContext(source(text, name), G, {filename: file});
    if (name === "packed-board.js") {
      const P = G.WafflePackedBoard, {make} = P;
      P.make = (...args) => { const board = make(...args); boards.push(board); return board; };
    }
  };
  G.importScripts = (...files) => { for (const f of files) run(path.resolve(path.dirname(home), f)); };
  // Cloned as a worker's messages are, so a row left in an answer is refused too.
  G.postMessage = message => { const m = structuredClone(message); if (m.type === "result") replies.get(m.id)?.(m); else if (m.type === "sync-error") errors.push(m.error); };
  if (!plain) vm.runInContext(many === 1 ? prelude : prelude.replace("(many = 1)", "(many = " + many + ")"), G);
  run(home);
  let generation = 0, requests = 0, ids = [];
  const send = data => G.onmessage({data: structuredClone(data)});
  const settle = async () => { for (let k = 0; k < 4; k++) await new Promise(done => setTimeout(done, 0)); };
  const begin = (fields = {}) => { send({type: "begin", generation: ++generation, revision: generation, ids, assembly: 1, ...fields}); return generation; };
  const batches = (type, index, rows) => { for (let k = 0; k < rows.length; k += 64) send({type, index, rows: rows.slice(k, k + 64)}); };
  function document(d, index) { const {items, ...fields} = d; send({type: "document", index, fields, pours: 1}); batches("items", index, items); }
  return {
    G, send, settle, begin, batches, document, errors, boards,
    async open(project) {
      const {documents, library, ...fields} = project;
      ids = documents.map(d => d.id);
      const at = begin({reset: true, fields, library: true});
      send({type: "definitions", rows: library || []});
      documents.forEach(document);
      send({type: "commit", generation: at}); await settle();
    },
    // changes: [id, row or null]; end "discard" drops the stream after it was sent.
    async edit(index, changes, append = [], end = "commit") {
      const at = begin();
      batches("updates", index, changes); batches("appends", index, append);
      send({type: end, generation: at});
      if (end === "discard") generation--;
      await settle();
    },
    ask(operation, args) {
      const id = ++requests;
      return new Promise(done => { replies.set(id, m => { replies.delete(id); done(m); }); send({type: "run", id, generation, operation, args}); });
    }
  };
}
// The guard as a script to run before a worker's own; both are strict.
const prelude = '"use strict";\n(' + guard + ")();\n";
module.exports = {guard, prelude, worker};
