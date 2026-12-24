"use strict";

// Load the native query compiler and the classic-scope translator in dependency order.
globalThis.WaffleDesignQueryWorkerModules = Object.freeze((/** @type {[string, string][]} */ ([
  ["WaffleDesignQueryRecord", "../../kernel/records/design-query-record.js"],
  ["WaffleCalculationIntent", "../../packages/calculations/calculation-intent.js"],
  ["WaffleCalculationCore", "../../packages/calculations/calculation-core.js"],
  ["WaffleNoteFields", "../../kernel/records/note-fields.js"],
  ["WaffleQueryFields", "../../packages/query/query-fields.js"],
  ["WaffleDesignQueryParser", "../../packages/query/design-query-parser.js"],
  ["WaffleDFA", "../../packages/dfm-dfa/dfa.js"],
  ["WaffleDesignQueryGeometry", "../../packages/query/design-query-geometry.js"],
  ["WaffleDesignQueryContext", "../../packages/query/design-query-context.js"],
  ["WaffleDesignQueryIndex", "../../packages/query/design-query-index.js"],
  ["WaffleDesignQuery", "../../packages/query/design-query.js"],
  ["WaffleQueryExchange", "../../packages/query/query-exchange.js"]
])).map(entry => Object.freeze(entry)));
