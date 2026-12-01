"use strict";

// Load the native query compiler and the classic-scope translator in dependency order.
globalThis.WaffleDesignQueryWorkerModules = Object.freeze((/** @type {[string, string][]} */ ([
  ["WaffleDesignQueryRecord", "../kernel/records/design-query-record.js"],
  ["WaffleCalculationIntent", "../notebook/calculation-intent.js"],
  ["WaffleCalculationCore", "../notebook/calculation-core.js"],
  ["WaffleNoteFields", "../kernel/records/note-fields.js"],
  ["WaffleQueryFields", "../checks/query-fields.js"],
  ["WaffleDesignQueryParser", "../checks/design-query-parser.js"],
  ["WaffleDesignQueryGeometry", "../checks/design-query-geometry.js"],
  ["WaffleDesignQueryContext", "../checks/design-query-context.js"],
  ["WaffleDesignQueryIndex", "../checks/design-query-index.js"],
  ["WaffleDesignQuery", "../checks/design-query.js"],
  ["WaffleQueryExchange", "../checks/query-exchange.js"]
])).map(entry => Object.freeze(entry)));
