"use strict";

globalThis.WafflePlacement = (() => {
  const A = Waffle;

  function newInstance(item, id = A.id()) {
    item.id = id;
    delete item.schSource;
    delete item.sourceRecord;
    delete item.altiumSourceId;
    delete item.altiumSourcePath;
    delete item.kicadSourceId;
    delete item.kicadPath;
    delete item.kicadPaths;
    delete item.kicadUuid;
    delete item.channel;
    delete item.channelGroup;
    delete item.sourceLink;
    if (item.kind === "part") item.link = A.id();
  }

  function refAllocator(project) {
    const used = new Set(), next = new Map();
    for (const doc of Waffle.everyDocument(project)) for (const item of doc.items) {
      if (item.kind === "part") used.add(item.ref.toUpperCase());
    }
    return prefix => {
      const key = prefix.toUpperCase();
      let number = next.get(key) || 1;
      while (used.has(key + number)) number++;
      used.add(key + number);
      next.set(key, number + 1);
      return prefix + number;
    };
  }

  function definitionKey(definition) {
    const {id, layerSpellings, ...content} = definition;
    // Definition records use JSON values. Sort object keys at each depth and keep array order.
    return JSON.stringify(content, (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
  }

  // A definition's descriptive fields: where it came from, whose layer names it uses, its description, its keywords and its footprint
  // filters. A definition saved before an importer kept one of them (an older block) is the same footprint as one that has it;
  // two that both have it and differ stay different.
  const DESCRIPTIVE = {source: d => d.source, layerConvention: d => d.layerConvention, description: d => d.description, keywords: d => d.parameters?.Keywords, filters: d => d.parameters?.["Footprint filters"]};
  function withoutDescription(definition) {
    const {source, layerConvention, description, ...rest} = definition;
    if (rest.parameters && ["Keywords", "Footprint filters"].some(key => Object.hasOwn(rest.parameters, key))) {
      const {Keywords, "Footprint filters": filters, ...parameters} = rest.parameters;
      if (Object.keys(parameters).length) rest.parameters = parameters; else delete rest.parameters;
    }
    return rest;
  }
  function sameDescriptive(a, b) {
    return Object.values(DESCRIPTIVE).every(get => {
      const av = get(a), bv = get(b);
      return av == null || bv == null || definitionKey({value: av}) === definitionKey({value: bv});
    });
  }
  // The definition in `library` that `definition` is: equal content, a descriptive field missing on either side.
  // Of several, the last, as a block placement has always taken it.
  function matchingDefinition(library, definition) {
    const key = definitionKey(withoutDescription(definition));
    return library.findLast(d => definitionKey(withoutDescription(d)) === key && sameDescriptive(d, definition)) || null;
  }
  // Indexed matcher for batch lookups against a growing library (O(L + Q) instead of O(L * Q)).
  function definitionMatcher(library) {
    const byKey = new Map();
    const add = d => {
      const k = definitionKey(withoutDescription(d));
      let list = byKey.get(k);
      if (!list) byKey.set(k, list = []);
      list.push(d);
    };
    for (const d of library) add(d);
    return {
      match(definition) {
        const list = byKey.get(definitionKey(withoutDescription(definition)));
        if (!list) return null;
        for (let i = list.length - 1; i >= 0; i--) if (sameDescriptive(list[i], definition)) return list[i];
        return null;
      },
      add
    };
  }

  return Object.freeze({newInstance, refAllocator, definitionKey, matchingDefinition, definitionMatcher});
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePlacement;
