"use strict";
// The tools of the agent (WaffleAgentTools). WaffleAgentToolList holds their names, descriptions, arguments and engine modules,
// written from the MCP server's own table. Here a call is checked against it and turned into an engine request, and a refusal
// becomes a plain sentence. No page, no engine and no state.
if (typeof require === "function") {
  if (!globalThis.WaffleI18n) require("../../shell/prefs-theme-i18n/i18n.js");
  if (!globalThis.WaffleButter) require("../../shell/commands-keymap/command-broker.js");
  if (!globalThis.WaffleAgentToolList) require("./agent-tool-list.js");
}
globalThis.WaffleAgentTools = (() => {
  const G = globalThis, tools = new Map(G.WaffleAgentToolList.map(tool => [tool.name, tool]));
  const old = new Map(G.WaffleAgentToolList.flatMap(tool => (tool.was || []).map(name => [name, tool.name])));
  // One sentence for each reason a tool is refused. {name} is what it is about: an object, a tool or a step.
  const t = G.WaffleI18n.define({
    "agentTools.readMode": "The agent is in Read mode and may not change the design. Switch to Review or Write to let it.",
    "agentTools.mirror": "This window only shows the project. Switch to the main project window to change it.",
    "agentTools.folder": "This project folder is read-only.",
    "agentTools.imported": "This imported design is read-only. Convert it to a Waffle project to change it.",
    "agentTools.changed": "The user changed the design while the draft was read. Call the tool again.",
    "agentTools.stale": "Another project or draft is open now, so this question can no longer work on its own.",
    "agentTools.noDocument": "No board or sheet is open.",
    "agentTools.notFound": "{name} is not in this design.",
    "agentTools.unavailable": "{name} is not available here.",
    "agentTools.unknownTool": "There is no tool {name}.",
    "agentTools.tooLarge": "The answer is too large. Ask for less, such as a smaller region.",
    "agentTools.tooOften": "This was asked for too often in one answer.",
    "agentTools.stopped": "Stopped. The draft is as it was before this call.",
    "agentTools.lost": "The work took too much time or memory and was ended. The draft is as it was before this call. Ask for less at once, such as fewer nets.",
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
    stale_source: () => t("agentTools.stale"), changed: () => t("agentTools.changed"), no_document: () => t("agentTools.noDocument"),
    not_found: name => t("agentTools.notFound", {name}), unavailable: name => t("agentTools.unavailable", {name}), unknown_tool: name => t("agentTools.unknownTool", {name}),
    payload_too_large: () => t("agentTools.tooLarge"), rate_limited: () => t("agentTools.tooOften"), stopped: () => t("agentTools.stopped"), lost: () => t("agentTools.lost")
  };

  /** The name a tool has now: agents and saved threads may still use an older one. */
  const current = name => old.get(name) ?? name;
  /** The tools of a mode ("read", "review" or "write"), as a model is told of them. */
  const list = mode => [...tools.values()].filter(tool => allowed(tool.name, mode)).map(({name, description, schema}) => ({name, description, inputSchema: schema}));
  const allowed = (name, mode) => tools.get(name)?.mode === "read" || tools.has(name) && (mode === "review" || mode === "write");

  // A tool calls a part by one of these. A model gives the one it met last, and means the same.
  const PART = ["designator", "component", "component_id", "part"];
  /** The arguments of a call, with the part under the name that this tool has for it. */
  function given(name, args) {
    const read = (schema, value) => {
      if (Array.isArray(value)) return value.map(v => read(schema?.items, v));
      if (!value || typeof value !== "object") return value;
      const known = schema?.properties || {}, as = key => !(key in known) && PART.includes(key) && PART.find(k => k in known && !(k in value)) || key;
      return Object.fromEntries(Object.entries(value).map(([key, v]) => [as(key), read(known[key], v)]));
    };
    return read(tools.get(name)?.schema, args);
  }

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

  /** True where a call of a changing tool only looks (a dry run, a status): it makes no step, so no lock of
   *  the design is in its way. */
  function looks(name, args) {
    const row = tools.get(name).looks;
    return !!row && Object.entries(row).every(([key, value]) => args[key] === value);
  }

  return Object.freeze({current, given, list, allowed, looks, check, request, refused});
})();
