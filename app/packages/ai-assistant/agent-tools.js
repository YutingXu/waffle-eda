"use strict";
// The tools of the agent (WaffleAgentTools). WaffleAgentToolList holds their names, descriptions, arguments and engine modules,
// written from the MCP server's own table. Here a call is checked against it and turned into an engine request, and every answer
// gets its shape: a step, or a refusal in a plain sentence. No page, no engine and no state.
if (typeof require === "function") {
  if (!globalThis.WaffleI18n) require("../../shell/prefs-theme-i18n/i18n.js");
  if (!globalThis.WaffleButter) require("../../shell/commands-keymap/command-broker.js");
  if (!globalThis.WaffleAgentToolList) require("./agent-tool-list.js");
}
globalThis.WaffleAgentTools = (() => {
  const G = globalThis, MAX_OPS = 5000; // changes in one draft, all its steps together
  const tools = new Map(G.WaffleAgentToolList.map(tool => [tool.name, tool]));
  // One sentence for each reason a tool is refused. {name} is what it is about: an object, a tool or a step.
  const t = G.WaffleI18n.define({
    "agentTools.readMode": "The agent is in Read mode and may not change the design. Switch to Review or Write to let it.",
    "agentTools.mirror": "This window only shows the project. Switch to the main project window to change it.",
    "agentTools.folder": "This project folder is read-only.",
    "agentTools.imported": "This imported design is read-only. Convert it to a Waffle project to change it.",
    "agentTools.locked": "{name} is locked. Only the user can unlock it.",
    "agentTools.stale": "The design changed in the meantime, so this result no longer fits it. Read it again and repeat the step.",
    "agentTools.noDocument": "No board or sheet is open.",
    "agentTools.noBoard": "This project has no board.",
    "agentTools.whichBoard": "This project has several boards. Name one with document_id.",
    "agentTools.whichObject": "{name} is there more than once. Name it by its ID.",
    "agentTools.notFound": "{name} is not in this design.",
    "agentTools.unavailable": "{name} is not available here.",
    "agentTools.unknownTool": "There is no tool {name}.",
    "agentTools.noStep": "The draft has no step {name}.",
    "agentTools.nothing": "This changes nothing.",
    "agentTools.tooMany": "With this, your draft has more than {count} changes. Change less, or take back a step.",
    "agentTools.tooLarge": "The answer is too large. Ask for less, such as a smaller region.",
    "agentTools.tooOften": "This was asked for too often in one answer.",
    "agentTools.stopped": "The user stopped this.",
    "agentTools.failed": "The tool failed and changed nothing.",
    "agentTools.findDocuments": "get_context lists the boards and sheets with their IDs.",
    "agentTools.findObjects": "find_objects finds objects by name and gives their IDs.",
    "agentTools.allRules": "Without rules, run_drc checks them all and names them.",
    "agentTools.unlock": "Only the user can unlock an object."
  });
  // What helps after a refusal of the engine, by the help it names (Waffle.refuse). Its own hint is for the tools of the MCP server.
  const HELP = {documents: () => t("agentTools.findDocuments"), objects: () => t("agentTools.findObjects"), rules: () => t("agentTools.allRules"), lock: () => t("agentTools.unlock")};
  // By the code that the bridge, the draft and the engine give.
  const REASONS = {
    read_mode: () => t("agentTools.readMode"), mirror: () => t("agentTools.mirror"), folder: () => t("agentTools.folder"), imported: () => t("agentTools.imported"),
    locked_object: name => t("agentTools.locked", {name}), stale_source: () => t("agentTools.stale"), no_document: () => t("agentTools.noDocument"),
    no_board: () => t("agentTools.noBoard"), ambiguous_board: () => t("agentTools.whichBoard"), ambiguous_target: name => t("agentTools.whichObject", {name}),
    not_found: name => t("agentTools.notFound", {name}), unavailable: name => t("agentTools.unavailable", {name}), unknown_tool: name => t("agentTools.unknownTool", {name}),
    no_step: name => t("agentTools.noStep", {name}), nothing: () => t("agentTools.nothing"), too_many_changes: () => t("agentTools.tooMany", {count: MAX_OPS}),
    payload_too_large: () => t("agentTools.tooLarge"), rate_limited: () => t("agentTools.tooOften"), stopped: () => t("agentTools.stopped")
  };

  /** The tools of a mode ("read", "review" or "write"), as a model is told of them. */
  const list = mode => [...tools.values()].filter(tool => allowed(tool.name, mode)).map(({name, description, schema}) => ({name, description, inputSchema: schema}));
  const allowed = (name, mode) => tools.get(name)?.mode === "read" || tools.has(name) && (mode === "review" || mode === "write");

  /** A refusal. why is a code of REASONS (name: what it is about), or the refusal of another owner: a sentence, an error, or
   *  the engine's answer to a change of a released design. An error that crossed a worker keeps its message, reason and help. */
  function refused(why, name = "") {
    if (typeof why === "string" && Object.hasOwn(REASONS, why)) return {refused: true, reason: REASONS[why](name)};
    const said = typeof why === "string" ? why : why?.reason || why?.read_only_revision || why?.message || t("agentTools.failed");
    return {refused: true, reason: [said, HELP[why?.help]?.()].filter(Boolean).join(" ")};
  }

  /** Null where the call may run, else its refusal. A wrong argument is answered with what the tool takes. */
  function check(name, args, mode) {
    const tool = tools.get(name);
    if (!tool) return refused("unknown_tool", name);
    if (!allowed(name, mode)) return refused("read_mode");
    try { G.WaffleButter.validateArguments({...tool.schema, ...tool.needs}, args, name); return null; }
    catch (error) {
      if (error.code !== "invalid_arguments") throw error;
      return refused(error);
    }
  }

  /** The engine call of a checked call, {op, args, modules}, or null for a tool that the page answers. revision: of the draft. */
  function request(name, args, revision) {
    const engine = tools.get(name).engine;
    if (!engine) return null;
    const given = Object.fromEntries(Object.entries(args).map(([key, value]) => [engine.names?.[key] ?? key, value]));
    const query = engine.op === "butter_command" ? {sourceRevision: revision} : {};
    return {op: engine.op, args: {...engine.set, ...query, ...(engine.under ? {[engine.under]: given} : given)}, modules: engine.modules};
  }

  /** True where a call of a changing tool only looks (a dry run, a status): it makes no step, and what the engine answers is
   *  the answer, as a reading tool's. */
  function looks(name, args) {
    const row = tools.get(name).looks;
    return !!row && Object.entries(row).every(([key, value]) => args[key] === value);
  }

  /** The answer of a changing tool. step: {id, title, documents, ops}, ops being its proposal operations. notes: sentences.
   *  problems: {introduced, resolved, open}. before: how many operations the draft had. */
  function changed(step, {notes = [], problems, before = 0} = {}) {
    if (!step.ops.length) return refused([t("agentTools.nothing"), ...notes].join(" "));
    if (before + step.ops.length > MAX_OPS) return refused("too_many_changes");
    return {step: {id: step.id, title: step.title, documents: [...step.documents], ops: step.ops.length}, ...(notes.length ? {notes} : {}), ...(problems ? {problems} : {})};
  }

  return Object.freeze({MAX_OPS, list, allowed, looks, check, request, changed, refused});
})();
