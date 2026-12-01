"use strict";

// Load the native query compiler and the classic-scope translator in dependency order.
globalThis.WaffleDesignQueryWorkerModules = Object.freeze((/** @type {[string, string][]} */ ([
  ["WaffleDesignQueryRecord", "../../kernel/records/design-query-record.js"],
  ["WaffleCalculationIntent", "../calculations/calculation-intent.js"],
  ["WaffleCalculationCore", "../calculations/calculation-core.js"],
  ["WaffleNoteFields", "../../kernel/records/note-fields.js"],
  ["WaffleQueryFields", "./query-fields.js"],
  ["WaffleDesignQueryParser", "./design-query-parser.js"],
  ["WaffleDesignQueryGeometry", "./design-query-geometry.js"],
  ["WaffleDesignQueryContext", "./design-query-context.js"],
  ["WaffleDesignQueryIndex", "./design-query-index.js"],
  ["WaffleDesignQuery", "./design-query.js"],
  ["WaffleQueryExchange", "./query-exchange.js"]
])).map(entry => Object.freeze(entry)));
