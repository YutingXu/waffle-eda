"use strict";
// What 5,000 rows cost in V8's heap and array buffers, in bytes a row, as a worker gets them (500 a message).
// Run by tests/core/packed-board.cjs: node --expose-gc packed-cost.cjs {"how": "plain" | "read" | "packed", ...}
//   read: plain, and their keys read once
//   fields: that many optional fields, each there or not; or columns: shapes of 64 rows with that many columns
// Prints {real, held}: held is the packed board's own account (bytes()).
const v8 = require("node:v8"), P = require("./app-source-paths.cjs").appFile("packed-board.js"), {make} = require(P);
const {how, fields, columns} = JSON.parse(process.argv[2]), n = 5000;
const names = ["locked", "dnp", "fitted", "side", "value", "height", "package", "mpn", "comment", "room", "power", "tolerance", "grade", "vendor"];
function row(k) {
  const out = columns ? {} : {id: "p" + k, kind: "part", def: "d", ref: "R" + k, x: k % 1000 + .5, y: 1, angle: 0}, h = Math.imul(k + 1, 2654435761) >>> 0;
  if (columns) for (let c = 0; c < columns; c++) out["f" + (Math.floor(k / 64) >> c & 1 ? c : c + 30)] = c % 2 ? k % 50 : true;
  else names.slice(0, fields).forEach((f, i) => { if (h >>> i + 8 & 1) out[f] = i % 2 ? true : "v"; });
  return out;
}
const heap = async () => {
  for (let k = 0; k < 6; k++) { globalThis.gc(); await new Promise(done => setTimeout(done, 2)); }
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};
require("./async-suite.cjs")(async () => {
  const B = make(), take = {plain: r => r, read: r => { Object.keys(r); return r; }, packed: B.add}[how], rows = new Array(n).fill(null);
  const message = from => v8.deserialize(v8.serialize(Array.from({length: 500}, (_, j) => row(from + j))));
  // What the first use of the module and of a message leaves behind.
  const warm = make(); message(0).slice(0, 200).forEach(r => { Object.keys(r); warm.add(r); });
  await heap();
  const before = await heap();
  for (let k = 0; k < n; k += 500) message(k).forEach((r, j) => { rows[k + j] = take(r); });
  const real = (await heap() - before) / rows.length;
  console.log(JSON.stringify({real, held: how === "packed" ? B.bytes() : null}));
});
