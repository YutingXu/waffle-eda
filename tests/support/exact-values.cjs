"use strict";
// Every value of an import's block of exact values (format-2-units.js exactReader), as rows:
// {owner, id, property, recordKind, unit, nativeValue, numerator, denominator}, the fraction being the exact value.
function exactRows(text) {
  if (text === undefined) return [];
  const block = WaffleFormat2Units.exactReader(text);
  return [...block.items].flatMap(([owner, ids]) => [...ids.keys()].flatMap(id =>
    [...block.item(owner, id)].map(([property, value]) => ({owner, id, property, ...value}))));
}
module.exports = {exactRows};
