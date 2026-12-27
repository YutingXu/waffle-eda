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

  // A definition's descriptive fields: where it came from, its description and its keywords. A definition
  // saved before an importer kept one of them (an older block) is the same footprint as one that has it;
  // two that both have it and differ stay different.
  const DESCRIPTIVE = {source: d => d.source, description: d => d.description, keywords: d => d.parameters?.Keywords};
  function withoutDescription(definition) {
    const {source, description, ...rest} = definition;
    if (rest.parameters && Object.hasOwn(rest.parameters, "Keywords")) {
      const {Keywords, ...parameters} = rest.parameters;
      if (Object.keys(parameters).length) rest.parameters = parameters; else delete rest.parameters;
    }
    return rest;
  }
  // The definition in `library` that `definition` is: equal content, a descriptive field missing on either side.
  // Of several, the last, as a block placement has always taken it.
  function matchingDefinition(library, definition) {
    const key = definitionKey(withoutDescription(definition));
    return library.findLast(d => definitionKey(withoutDescription(d)) === key && Object.values(DESCRIPTIVE).every(get => {
      const a = get(d), b = get(definition);
      return a == null || b == null || definitionKey({value:a}) === definitionKey({value:b});
    })) || null;
  }

  return Object.freeze({newInstance, refAllocator, definitionKey, matchingDefinition});
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePlacement;
