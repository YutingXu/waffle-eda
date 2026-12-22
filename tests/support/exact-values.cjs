"use strict";
// Every value of an import's block of exact values (format-2-units.js exactReader), as rows:
// {owner, id, property, recordKind, unit, nativeValue, numerator, denominator}, the fraction being the exact value.
function exactRows(text) {
  if (text === undefined) return [];
  const block = WaffleFormat2Units.exactReader(text);
  return [...block.items].flatMap(([owner, ids]) => [...ids.keys()].flatMap(id =>
    [...block.item(owner, id)].map(([property, value]) => ({owner, id, property, ...value}))));
}
// The witness text (provenance.exactWitness) that builds between 0.8.7 and the block wrote for values on the source's
// grid; format-2-model.js witnessOf still reads it.
function witnessText(rows) {
  const items = new Map();
  for (const {owner, id, recordKind, property, nativeValue} of rows) {
    const key = owner + "\t" + id;
    if (!items.has(key)) items.set(key, []);
    items.get(key).push(WaffleGeometry.fnvDjb2([owner, id, recordKind, property, nativeValue].join("\0")));
  }
  const text = Buffer.from([...items.keys()].join("\n")), sets = [...items.values()].map(set => set.sort(([a, b], [c, d]) => a - c || b - d));
  const words = list => Buffer.from(Uint32Array.from(list).buffer);
  return "w1:" + rows.length + ":" + Buffer.concat([words([text.length]), text, words([sets.length, ...sets.map(set => set.length), ...sets.flat(2)])]).toString("base64");
}
module.exports = {exactRows, witnessText};
