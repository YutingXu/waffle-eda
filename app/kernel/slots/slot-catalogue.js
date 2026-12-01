"use strict";
// Kernel Slot Catalogue: declarative catalogue of all feature extension slots, their protocol shapes,
// permitted existing permissions, headless eligibility, and binding runtime/startup budgets.
globalThis.WaffleSlotCatalogue = (() => {
  const SHAPES = Object.freeze(["declaration", "view", "stream", "job", "gesture", "draw"]);
  const HEADLESS_SHAPES = Object.freeze(["declaration", "job"]);
  const STATUSES = Object.freeze(["proposed", "experimental", "stable"]);
  const CARDINALITIES = Object.freeze(["single", "multi"]);
  // Consent policy: reuse existing extension permission kinds; never invent new permission kinds here.
  const ALLOWED_PERMISSIONS = Object.freeze([
    "read:motion",
    "read:project",
    "ai:provider",
    "propose:edits",
    "write:edits",
    "outputs:write",
    "ui:panel",
    "ui:widgets",
    "ui:command",
    "ui:decorations",
    "run:external",
  ]);
  const NETWORK_PERMISSION = /^network:(([a-z0-9-]+(\.[a-z0-9-]+)+)(:\d{1,5})?|localhost)$/;
  const SLOT_ID_RE = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/;
  const PKG_ID_RE = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)+$/i;

  const isPlain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const deepFreeze = obj => {
    if (!obj || typeof obj !== "object") return obj;
    Object.freeze(obj);
    for (const k of Object.keys(obj)) deepFreeze(obj[k]);
    return obj;
  };
  const isAllowedPermission = permission =>
    typeof permission === "string" &&
    (ALLOWED_PERMISSIONS.includes(permission) || NETWORK_PERMISSION.test(permission));

  function validateBudgets(raw, shape) {
    if (!isPlain(raw)) throw Error("Slot budgets must be an object.");
    const clean = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === "startupBytes" || k === "maxEmissions") {
        if (!Number.isSafeInteger(v) || v < 0) throw Error("Slot budget " + k + " must be a non-negative integer.");
      } else if (k === "maxOverBudgetFrames") {
        if (!Number.isSafeInteger(v) || v < 1) throw Error("Slot budget " + k + " must be a positive integer.");
      } else if (!Number.isFinite(v) || v <= 0) {
        throw Error("Slot budget " + k + " must be a positive number.");
      }
      clean[k] = v;
    }
    if (!(clean.maxPayloadBytes > 0)) throw Error("Slot budgets require maxPayloadBytes.");
    if ((shape === "job" || shape === "stream" || shape === "view") && !(clean.timeoutMs > 0)) {
      throw Error("Slot shape " + shape + " requires a positive timeoutMs budget.");
    }
    if (shape === "stream" && !Number.isSafeInteger(clean.maxEmissions)) {
      throw Error("Slot shape stream requires maxEmissions budget.");
    }
    if ((shape === "gesture" || shape === "draw") && !(clean.frameBudgetMs > 0)) {
      throw Error("Slot shape " + shape + " requires frameBudgetMs budget.");
    }
    return clean;
  }

  function validateEntry(entry) {
    if (!isPlain(entry)) throw Error("Slot catalogue entry must be an object.");
    if (typeof entry.id !== "string" || !SLOT_ID_RE.test(entry.id) || entry.id.length > 80) {
      throw Error("Invalid slot id: " + entry.id);
    }
    if (!SHAPES.includes(entry.shape)) throw Error("Invalid slot shape for " + entry.id + ": " + entry.shape);
    if (!CARDINALITIES.includes(entry.cardinality)) {
      throw Error("Invalid slot cardinality for " + entry.id + ": " + entry.cardinality);
    }
    const status = entry.status || (entry.shape === "draw" ? "proposed" : "experimental");
    if (!STATUSES.includes(status)) throw Error("Invalid slot status for " + entry.id + ": " + status);
    if (entry.shape === "draw" && status !== "proposed") {
      throw Error("Draw slots must remain proposed until a second independent renderer exists.");
    }
    const expectedHeadless = HEADLESS_SHAPES.includes(entry.shape);
    const headless = entry.headless === undefined ? expectedHeadless : Boolean(entry.headless);
    if (headless !== expectedHeadless) {
      throw Error("Slot " + entry.id + " (" + entry.shape + ") has invalid headless setting " + headless + ".");
    }
    const permissions = entry.permissions === undefined ? [] : entry.permissions;
    if (!Array.isArray(permissions) || permissions.some(p => !isAllowedPermission(p))) {
      throw Error("Slot " + entry.id + " uses an unknown permission kind.");
    }
    const standardProvider = entry.standardProvider === undefined ? null : entry.standardProvider;
    if (standardProvider !== null && (typeof standardProvider !== "string" || !PKG_ID_RE.test(standardProvider))) {
      throw Error("Slot " + entry.id + " has invalid standardProvider: " + standardProvider);
    }
    const budgets = validateBudgets(entry.budgets, entry.shape);
    return deepFreeze({
      id: entry.id,
      shape: entry.shape,
      cardinality: entry.cardinality,
      status,
      headless,
      permissions: [...new Set(permissions)],
      standardProvider,
      budgets,
      description: typeof entry.description === "string" ? entry.description : "",
    });
  }

  const entries = new Map();

  function define(entry) {
    const clean = validateEntry(entry);
    if (entries.has(clean.id)) throw Error("Duplicate slot catalogue id: " + clean.id);
    entries.set(clean.id, clean);
    return clean;
  }

  const BUILTIN_SLOTS = [
    {
      id: "fab.preset",
      shape: "declaration",
      cardinality: "multi",
      status: "experimental",
      headless: true,
      permissions: [],
      standardProvider: "waffle.fab-presets",
      budgets: {maxPayloadBytes: 4 * 1024 * 1024, startupBytes: 0},
      description: "Fabrication house design rules, stackups, limits, and output job presets.",
    },
    {
      id: "theme.preset",
      shape: "declaration",
      cardinality: "multi",
      status: "experimental",
      headless: true,
      permissions: [],
      standardProvider: "waffle.themes",
      budgets: {maxPayloadBytes: 2 * 1024 * 1024, startupBytes: 0},
      description: "Named light/dark editor color themes.",
    },
    {
      id: "translator.descriptor",
      shape: "declaration",
      cardinality: "multi",
      status: "experimental",
      headless: true,
      permissions: [],
      standardProvider: "waffle.translators",
      budgets: {maxPayloadBytes: 512 * 1024, startupBytes: 0},
      description: "Supported import/export file formats and sniff capabilities.",
    },
    {
      id: "autorouter.solve",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project", "propose:edits"],
      standardProvider: "waffle.autorouter.v1",
      budgets: {timeoutMs: 300000, maxPayloadBytes: 32 * 1024 * 1024, memoryMb: 2048, startupBytes: 0},
      description: "PCB autorouter job returning routed track/via proposals.",
    },
    {
      id: "calculators.compute",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["ui:command"],
      standardProvider: "waffle.calculators",
      budgets: {timeoutMs: 10000, maxPayloadBytes: 2 * 1024 * 1024, memoryMb: 256, startupBytes: 0},
      description: "Design-aware engineering calculator evaluations.",
    },
    {
      id: "drc.check",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project"],
      standardProvider: "waffle.drc",
      budgets: {timeoutMs: 120000, maxPayloadBytes: 32 * 1024 * 1024, memoryMb: 2048, startupBytes: 0},
      description: "PCB design rule check engine.",
    },
    {
      id: "erc.check",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project"],
      standardProvider: "waffle.erc",
      budgets: {timeoutMs: 60000, maxPayloadBytes: 16 * 1024 * 1024, memoryMb: 1024, startupBytes: 0},
      description: "Schematic electrical rule check engine.",
    },
    {
      id: "bom.generate",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project"],
      standardProvider: "waffle.bom",
      budgets: {timeoutMs: 30000, maxPayloadBytes: 16 * 1024 * 1024, memoryMb: 512, startupBytes: 0},
      description: "Bill of materials collection and grouping.",
    },
    {
      id: "analysis.impedance",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project"],
      standardProvider: "waffle.impedance",
      budgets: {timeoutMs: 60000, maxPayloadBytes: 8 * 1024 * 1024, memoryMb: 1024, startupBytes: 0},
      description: "Transmission line and differential pair field solver.",
    },
    {
      id: "analysis.pdn",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project"],
      standardProvider: "waffle.pdn",
      budgets: {timeoutMs: 120000, maxPayloadBytes: 16 * 1024 * 1024, memoryMb: 2048, startupBytes: 0},
      description: "Power delivery network DC voltage drop and current density solver.",
    },
    {
      id: "analysis.thermal",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project"],
      standardProvider: "waffle.thermal",
      budgets: {timeoutMs: 120000, maxPayloadBytes: 16 * 1024 * 1024, memoryMb: 2048, startupBytes: 0},
      description: "Board thermal dissipation and temperature rise solver.",
    },
    {
      id: "analysis.stress",
      shape: "job",
      cardinality: "single",
      status: "experimental",
      headless: true,
      permissions: ["read:project"],
      standardProvider: "waffle.stress",
      budgets: {timeoutMs: 60000, maxPayloadBytes: 8 * 1024 * 1024, memoryMb: 1024, startupBytes: 0},
      description: "Component electrical and thermal stress derating check.",
    },
    {
      id: "translator.import",
      shape: "job",
      cardinality: "multi",
      status: "experimental",
      headless: true,
      permissions: ["propose:edits"],
      standardProvider: "waffle.translators",
      budgets: {timeoutMs: 120000, maxPayloadBytes: 1024 * 1024 * 1024, memoryMb: 2048, startupBytes: 0},
      description: "Design and library importers producing Native Format 2.0 documents.",
    },
    {
      id: "translator.export",
      shape: "job",
      cardinality: "multi",
      status: "experimental",
      headless: true,
      permissions: ["read:project", "outputs:write"],
      standardProvider: "waffle.translators",
      budgets: {timeoutMs: 120000, maxPayloadBytes: 1024 * 1024 * 1024, memoryMb: 2048, startupBytes: 0},
      description: "Design, library, and fabrication output exporters.",
    },
    {
      id: "palette.search",
      shape: "stream",
      cardinality: "multi",
      status: "experimental",
      headless: false,
      permissions: ["ui:command"],
      standardProvider: "waffle.palette",
      budgets: {timeoutMs: 2000, maxPayloadBytes: 1024 * 1024, maxEmissions: 200, startupBytes: 0},
      description: "Command and insert palette search providers.",
    },
    {
      id: "notebook.widget",
      shape: "view",
      cardinality: "multi",
      status: "experimental",
      headless: false,
      permissions: ["ui:widgets"],
      standardProvider: "waffle.widgets",
      budgets: {timeoutMs: 1000, maxPayloadBytes: 256 * 1024, startupBytes: 0},
      description: "Declarative notebook widget views and state interaction handlers.",
    },
    {
      id: "tool.panel",
      shape: "view",
      cardinality: "multi",
      status: "experimental",
      headless: false,
      permissions: ["ui:panel"],
      standardProvider: "waffle.panels",
      budgets: {timeoutMs: 2000, maxPayloadBytes: 1024 * 1024, startupBytes: 0},
      description: "Declarative dock panel views.",
    },
    {
      id: "pcb.route",
      shape: "gesture",
      cardinality: "single",
      status: "experimental",
      headless: false,
      permissions: ["read:project", "propose:edits", "ui:decorations"],
      standardProvider: "waffle.pcb-routing",
      budgets: {frameBudgetMs: 16, maxOverBudgetFrames: 5, timeoutMs: 5000, maxPayloadBytes: 4 * 1024 * 1024, startupBytes: 0},
      description: "Interactive PCB push/shove/hug routing gesture session.",
    },
    {
      id: "canvas.renderer",
      shape: "draw",
      cardinality: "single",
      status: "proposed",
      headless: false,
      permissions: ["read:project", "ui:decorations"],
      standardProvider: "waffle.canvas-2d",
      budgets: {frameBudgetMs: 16, maxOverBudgetFrames: 5, maxPayloadBytes: 16 * 1024 * 1024, startupBytes: 0},
      description: "Proposed canvas rendering backend slot (remains proposed until a second real renderer exists).",
    },
  ];

  for (const spec of BUILTIN_SLOTS) define(spec);

  const list = () => [...entries.values()];
  const get = id => entries.get(id) || null;
  const has = id => entries.has(id);
  const byShape = shape => list().filter(s => s.shape === shape);

  return Object.freeze({
    SHAPES,
    HEADLESS_SHAPES,
    STATUSES,
    CARDINALITIES,
    ALLOWED_PERMISSIONS,
    isAllowedPermission,
    validateEntry,
    list,
    get,
    has,
    byShape,
    define,
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSlotCatalogue;
