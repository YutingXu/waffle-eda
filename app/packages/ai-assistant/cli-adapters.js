"use strict";
// Headless Local CLI Agent Adapter Registry, Protocol Normalizer & Outcome Resolver (DOM-free).
// Single owner of CLI candidate paths, turn specs, ACP permission gating (via WaffleAgentTools),
// NDJSON event normalization, and exit outcome classification. Zero external config mutation.
// An agent reaches Waffle's tools and nothing else: its arguments turn off its own tools, the user's settings, hooks, plugins,
// memory and other MCP servers. confined: false marks one whose documentation has no way to do that; Access says so.
// tellsAccount: true marks one that tells its model the address of the account, with no documented way to leave that out.
if (!globalThis.WaffleAgentTools && typeof require === "function") require("./agent-tools.js");
if (!globalThis.WaffleAgentBrief && typeof require === "function") require("./agent-brief.js");
globalThis.WaffleCLIAdapters = (() => {
  const G = globalThis;
  const MAX_PROBE = 16;

  function makeCandidates(bin, {localFirst = false, npmGlobal = true, winDir = bin, extraUnix = [], extraWin = []} = {}) {
    const local = "~/.local/bin/" + bin;
    const npm = npmGlobal ? ["~/.npm-global/bin/" + bin] : [];
    const mac = localFirst
      ? [local, "/opt/homebrew/bin/" + bin, "/usr/local/bin/" + bin, ...npm, ...extraUnix]
      : ["/opt/homebrew/bin/" + bin, "/usr/local/bin/" + bin, local, ...npm, ...extraUnix];
    const linux = localFirst
      ? [local, "/usr/local/bin/" + bin, "/usr/bin/" + bin, ...npm, ...extraUnix]
      : ["/usr/local/bin/" + bin, "/usr/bin/" + bin, local, ...npm, ...extraUnix];
    const winLocal = "%USERPROFILE%\\.local\\bin\\" + bin + ".exe";
    const winProg = "%LOCALAPPDATA%\\Programs\\" + winDir + "\\" + bin + ".exe";
    const win = localFirst ? [winLocal, winProg, ...extraWin] : [winProg, winLocal, ...extraWin];
    return Object.freeze({
      macos: Object.freeze(mac),
      linux: Object.freeze(linux),
      windows: Object.freeze(win)
    });
  }

  // "{instructions}" stands for the standing instructions, and "{instructions_toml}" for them as a TOML string. An agent
  // whose arguments have neither gets them in front of the question.
  const config = pairs => pairs.flatMap(pair => ["-c", pair]);
  const ADAPTERS = Object.freeze([
    // code.claude.com/docs/en/cli-reference, /settings-reference
    Object.freeze({
      id: "claude-code", label: "Claude Code", protocol: "claude-stream-json",
      loginCmd: "claude auth login", interactive: false, mcpConfig: true, confined: true, tellsAccount: true,
      args: Object.freeze(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--no-session-persistence",
        "--mcp-config", "{mcp_config}", "--strict-mcp-config", "--tools", "", "--allowedTools", "mcp__waffle__*", "--permission-mode", "dontAsk",
        "--setting-sources", "", "--settings", JSON.stringify({autoMemoryEnabled: false, disableAllHooks: true, disableClaudeAiConnectors: true, enableArtifact: false}),
        "--disable-slash-commands", "--no-chrome", "--system-prompt", "{instructions}"]),
      candidates: makeCandidates("claude", {localFirst: true, extraUnix: ["~/.claude/local/claude"], extraWin: ["%APPDATA%\\npm\\claude.exe"]})
    }),
    // learn.chatgpt.com/docs/developer-commands, /docs/config-file/config-reference. Its events carry whole messages only.
    Object.freeze({
      id: "codex", label: "Codex", protocol: "codex-json",
      loginCmd: "codex login", interactive: false, mcpConfig: false, confined: true,
      args: Object.freeze(["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--sandbox", "read-only",
        ...config(["mcp_servers.waffle.command={waffle_mcp_command}", "mcp_servers.waffle.args={waffle_mcp_args_toml}",
          'mcp_servers.waffle.env_vars=["WAFFLE_LIVE_ENDPOINT","WAFFLE_LIVE_TOKEN"]', 'mcp_servers.waffle.default_tools_approval_mode="approve"',
          "mcp_servers.waffle.required=true", 'approval_policy="never"', 'web_search="disabled"', "project_doc_max_bytes=0",
          "skills.include_instructions=false", "skills.bundled.enabled=false",
          ...["shell_tool", "unified_exec", "view_image", "apps", "hooks", "multi_agent", "memories", "remote_plugin"].map(name => "features." + name + "=false"),
          "developer_instructions={instructions_toml}"]), "-"]),
      candidates: makeCandidates("codex")
    }),
    // antigravity.google/docs/cli/acp: "The agent, its tools, and your settings come from Antigravity CLI".
    Object.freeze({
      id: "antigravity", label: "Antigravity", protocol: "acp",
      loginCmd: "agy acp --login", interactive: true, mcpConfig: false, confined: false,
      args: Object.freeze(["acp", "--sandbox"]),
      candidates: makeCandidates("agy", {npmGlobal: false, winDir: "Antigravity", extraUnix: ["~/.antigravity/bin/agy"]})
    }),
    // github.com/google-gemini/gemini-cli docs/reference/configuration.md: flags for servers and extensions, none for its tools.
    Object.freeze({
      id: "gemini-cli", label: "Gemini CLI", protocol: "acp",
      loginCmd: "gemini", interactive: true, mcpConfig: false, confined: false,
      args: Object.freeze(["--acp", "--approval-mode", "default", "--allowed-mcp-server-names", "waffle", "--extensions", "none"]),
      candidates: makeCandidates("gemini")
    }),
    // docs.earendil.com/pi/latest/cli.md, /mcp.md. It reads .pi/mcp.json in its working folder, which the host writes and
    // --approve trusts for this run.
    Object.freeze({
      id: "pi", label: "Pi", protocol: "pi-json",
      loginCmd: "pi auth login", interactive: false, mcpConfig: true, confined: true,
      args: Object.freeze(["--mode", "json", "-p", "--no-session", "--approve", "--no-extensions", "--extension", "builtin:mcp", "--no-skills", "--no-prompt-templates",
        "--no-themes", "--no-context-files", "--tools", "mcp__waffle__*", "--system-prompt", "{instructions}"]),
      candidates: makeCandidates("pi")
    })
  ]);

  const BY_ID = new Map(ADAPTERS.map(a => [a.id, a]));
  const get = id => BY_ID.get(id) ?? null;
  const list = () => ADAPTERS;

  function candidatePaths(id, platform = "macos") {
    const adapter = get(id);
    if (!adapter) return [];
    const key = platform === "windows" || platform === "linux" ? platform : "macos";
    return (adapter.candidates[key] || []).slice(0, MAX_PROBE);
  }

  /** What an agent is told of a question: the text, behind the instructions where it has no other place for them. */
  function composePrompt(agentId, text) {
    const told = get(agentId)?.args.some(a => a.includes("{instructions"));
    return (told ? "" : G.WaffleAgentBrief.INSTRUCTIONS + "\n\n") + String(text || "");
  }

  function buildTurnSpec({agentId, turnId, prompt, idleTimeoutMs = 120000, wallTimeoutMs = 600000} = {}) {
    const adapter = get(agentId);
    if (!adapter) throw Error("Unknown local CLI adapter: " + agentId);
    const text = G.WaffleAgentBrief.INSTRUCTIONS;
    return {
      turnId,
      agentId: adapter.id,
      args: adapter.args.map(a => a.replace("{instructions}", () => text).replace("{instructions_toml}", () => JSON.stringify(text))),
      stdinText: adapter.interactive ? "" : composePrompt(agentId, prompt),
      keepStdinOpen: adapter.interactive,
      includeWaffleMcpConfig: adapter.mcpConfig,
      includeWaffleEnvInChild: !adapter.mcpConfig,
      idleTimeoutMs,
      wallTimeoutMs
    };
  }

  // ------------------------------------------------------------------ ACP JSON-RPC framing & permission gate
  const acpFrame = body => JSON.stringify({jsonrpc: "2.0", ...body}) + "\n";
  const buildAcpInit = (id = 1) => acpFrame({
    id, method: "initialize",
    params: {protocolVersion: 1, clientInfo: {name: "waffle-eda", version: G.WaffleAbout?.VERSION || "0.8.10"}, clientCapabilities: {}}
  });
  const buildAcpNewSession = ({id = 2, mcpCommand = "", mcpArgs = ["--mcp-stdio"], mcpEnv = {}, cwd = ""} = {}) => acpFrame({
    id, method: "session/new",
    params: {cwd, mcpServers: mcpCommand ? [{name: "waffle", command: mcpCommand, args: Array.isArray(mcpArgs) ? mcpArgs : ["--mcp-stdio"],
      env: Object.entries(mcpEnv || {}).map(([name, value]) => ({name, value}))}] : []}
  });
  const buildAcpPrompt = ({id = 3, sessionId, text} = {}) => acpFrame({
    id, method: "session/prompt",
    params: {sessionId, prompt: [{type: "text", text: String(text || "")}]}
  });

  const FORBIDDEN_ACP_KINDS = new Set(["execute", "edit", "delete", "fetch", "move", "think"]);

  function evaluateAcpPermission(params, {trustMode = "read"} = {}) {
    const tc = params?.toolCall;
    if (!tc || typeof tc !== "object") return {allow: false, optionId: null};
    const kind = typeof tc.kind === "string" ? tc.kind.toLowerCase() : "";
    if (kind && FORBIDDEN_ACP_KINDS.has(kind)) return {allow: false, optionId: null};
    const own = tc._meta?.["gemini-cli"]?.mcp; // Gemini CLI names the server and the tool here (docs/cli/acp-mode.md)
    const rawName = own ? own.server_name + ":" + own.tool_name : typeof tc.name === "string" ? tc.name.trim() : ""; // never from rawInput: the model writes it
    const m = /^(?:mcp__waffle__|waffle[:/])([a-z0-9_]+)$/.exec(rawName);
    if (!m || !G.WaffleAgentTools.allowed(G.WaffleAgentTools.current(m[1]), trustMode)) return {allow: false, optionId: null};
    const opt = Array.isArray(params?.options)
      ? params.options.find(o => o && o.kind === "allow_once" && typeof o.optionId === "string" && o.optionId)
      : null;
    return opt ? {allow: true, optionId: opt.optionId} : {allow: false, optionId: null};
  }

  function buildAcpPermissionReply(id, allow, optionId) {
    const grant = allow === true && typeof optionId === "string" && optionId.length > 0;
    return acpFrame({id, result: grant ? {outcome: {outcome: "selected", optionId}} : {outcome: {outcome: "cancelled"}}});
  }

  // ------------------------------------------------------------------ stream normalization
  const errorEvent = (raw, fallback) => {
    const message = String(raw || fallback);
    return {type: "error", code: classifyMessage(message) || "provider_failed", message};
  };
  const toolStart = (id, name, input) => ({type: "tool_start", id: id || "", name: String(name || "tool"), input: input || {}});
  const toolEnd = (id, name, result, isError) => ({type: "tool_end", id: id || "", name: String(name || ""), result: extractTextParts(result), isError: !!isError});

  function extractTextParts(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map(p => typeof p === "string" ? p : (p && typeof p.text === "string" ? p.text : "")).join("");
  }

  // What an agent is at, where its program tells: it thinks, or it writes the call of a tool, which is seconds before that call is made.
  const THINKING = {type: "phase"}, calling = name => ({type: "phase", tool: String(name || "")});

  function parseClaudeLine(obj) {
    if (obj.type === "stream_event" && obj.event?.type === "content_block_delta" && typeof obj.event.delta?.text === "string") {
      return [{type: "delta", text: obj.event.delta.text}];
    }
    if (obj.type === "stream_event" && obj.event?.type === "content_block_start") {
      const block = obj.event.content_block;
      return block?.type === "tool_use" ? [calling(block.name)] : block?.type === "thinking" ? [THINKING] : [];
    }
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      if (obj.error) return [errorEvent(extractTextParts(obj.message.content) || obj.error, obj.error)];
      const out = [];
      for (const b of obj.message.content) {
        if (b?.type === "text" && typeof b.text === "string" && b.text) out.push({type: "message", text: b.text});
        else if (b?.type === "tool_use") out.push(toolStart(b.id, b.name, b.input));
      }
      return out;
    }
    if (obj.type === "user" && Array.isArray(obj.message?.content)) {
      return obj.message.content.filter(b => b?.type === "tool_result")
        .map(b => toolEnd(b.tool_use_id, b.name, b.content, b.is_error));
    }
    if (obj.type === "result") {
      if (obj.is_error) return [errorEvent(obj.result || obj.errors?.[0], "CLI returned an error.")];
      if (typeof obj.result === "string" && obj.result) return [{type: "final", text: obj.result}];
    }
    return [];
  }

  // What Codex says without doing anything. Every other item is a call of a tool, also a kind that is not known here.
  const CODEX_NOTES = new Set(["agent_message", "reasoning", "todo_list", "error"]);
  const codexTool = item => item.type !== "mcp_tool_call" ? String(item.type) : (item.server && item.server !== "waffle" ? "mcp__" + item.server + "__" : "") + item.tool;
  function parseCodexLine(obj) {
    const item = obj.item, call = item && !CODEX_NOTES.has(item.type), ran = item?.type !== "mcp_tool_call";
    if (obj.type === "item.completed" && item) {
      if (item.type === "agent_message" && typeof item.text === "string") return [{type: "message", text: item.text}];
      if (call) return [{...toolEnd(item.id, codexTool(item), item.output ?? item.aggregated_output ?? "", item.status === "failed"), ran}];
    } else if (obj.type === "item.started" && call) {
      return [{...toolStart(item.id, codexTool(item), item.arguments), ran}];
    } else if (obj.type === "item.started" && item?.type === "reasoning") {
      return [THINKING];
    } else if (obj.type === "error" || obj.type === "turn.failed") {
      return [errorEvent(obj.message || obj.error?.message, "Codex turn failed.")];
    }
    return [];
  }

  function parseAcpLine(obj) {
    if (obj.method === "session/update" && obj.params?.update) {
      const u = obj.params.update, kind = u.sessionUpdate || u.type;
      if (kind === "agent_message_chunk" && typeof u.content?.text === "string") return [{type: "delta", text: u.content.text}];
      if (kind === "agent_thought_chunk") return [THINKING];
      if (kind === "tool_call") return [toolStart(u.toolCallId, u.title || u.name, u.rawInput)];
      if (kind === "tool_call_update" && (u.status === "completed" || u.status === "failed")) {
        return [toolEnd(u.toolCallId, u.title || u.name, u.content, u.status === "failed")];
      }
      return [];
    }
    if (obj.method === "session/request_permission" && obj.id != null) {
      return [{type: "acp_permission", id: obj.id, params: obj.params || {}}];
    }
    if (obj.id != null && (Object.prototype.hasOwnProperty.call(obj, "result") || Object.prototype.hasOwnProperty.call(obj, "error"))) {
      return [{type: "acp_response", id: obj.id, result: obj.result, error: obj.error}];
    }
    return [];
  }

  function parsePiLine(obj) {
    const part = obj.type === "message_update" && obj.assistantMessageEvent;
    if (part?.type === "text_delta" && typeof part.delta === "string") return [{type: "delta", text: part.delta}];
    if (part?.type === "thinking_start") return [THINKING];
    if (obj.type === "message_end" && obj.message?.role === "assistant") {
      const text = extractTextParts(obj.message.content);
      return text ? [{type: "message", text}] : [];
    }
    if (obj.type === "tool_execution_start") return [toolStart(obj.toolCallId, obj.toolName, obj.args)];
    if (obj.type === "tool_execution_end") return [toolEnd(obj.toolCallId, obj.toolName, obj.result?.content ?? obj.result, obj.isError)];
    if (obj.type === "auto_retry_end" && obj.success === false) return [errorEvent(obj.finalError, "CLI error.")];
    if (obj.type === "error") return [errorEvent(obj.message || obj.error, "CLI error.")];
    return [];
  }

  const PARSERS = Object.freeze({
    "claude-stream-json": parseClaudeLine,
    "codex-json": parseCodexLine,
    acp: parseAcpLine,
    "pi-json": parsePiLine
  });

  function parseLine(agentId, obj) {
    if (!obj || typeof obj !== "object") return [];
    const adapter = get(agentId);
    const parser = adapter && PARSERS[adapter.protocol];
    return parser ? parser(obj) : [];
  }

  // ------------------------------------------------------------------ error & exit outcome classification
  function classifyMessage(text) {
    const s = String(text || "");
    if (/another .{0,40}process is refreshing/i.test(s)) return null; // Claude Code: passes by itself, and the login is good
    if (/(?:not (?:logged|signed) in|please (?:log|sign) ?in|(?:log|sign) ?in again|run \/login|auth login|authentication[ _](?:required|failed)|failed to authenticate|unauthorized|invalid (?:api key|authentication)|expired token|token (?:has )?(?:expired|been revoked|revoked)|(?:login|session)(?: has)? (?:expired|reached its time limit)|\b401\b|login required)/i.test(s)) {
      return "auth_required";
    }
    if (/(?:rate limit|usage limit|too many requests|quota exceeded|\b429\b|overloaded)/i.test(s)) {
      return "rate_limited";
    }
    if (/(?:changed on disk|moved or changed target|not configured)/i.test(s)) {
      return "binary_drift";
    }
    return null;
  }

  /** Whether a tool call is one that a confined agent cannot have made with what Waffle gave it. ToolSearch only looks up the tools it has. */
  const foreign = (adapter, name) => adapter.confined && name !== "ToolSearch" && !G.WaffleAgentTools.allowed(G.WaffleAgentTools.current(String(name).replace(/^mcp__waffle__/, "")), "write");

  /** Follows the calls of a turn. Answers the name of a call that a confined agent made with a tool of its own, once it ran:
   *  one that the program refused did nothing. An end is judged by its own name too, its start may not have been reported. */
  function watchCalls(adapter) {
    const own = new Map();
    return ({type, id, name, ran, isError}) => {
      if (name && foreign(adapter, name)) own.set(id, name);
      return (ran || type === "tool_end" && !isError) && own.get(id) || null;
    };
  }

  /** Notes a tool call in a turn. A local agent reports a call twice, on its own output (from "cli", with an id) and over
   *  MCP (from "mcp"), in either order: the second report joins the first, so a call is stored once. */
  function noteCall(reads, from, {id, name, input}) {
    const tool = String(name || "").replace(/^mcp__[a-z0-9-]+__/i, ""), args = JSON.stringify(input || {}, null, 2);
    const waiting = reads.filter(r => r.tool === tool && r.from && r.from !== from), had = waiting.find(r => r.args === args) || waiting[0];
    if (had) { had.from = null; if (id) had.id = id; if (input && args !== "{}") had.args = args; return had; }
    const call = {...(id ? {id} : {}), tool, from, state: "running", summary: "running", args};
    reads.push(call);
    return call;
  }
  /** How a noted call ended: refused on either side is refused. */
  function endCall(call, failed, result) {
    call.state = call.summary = failed || call.state === "failed" ? "failed" : "done";
    delete call.progress;
    if (result) call.detail = String(result).slice(0, 1024);
  }

  /** Follows what the agent of a turn writes: turn.streamText, turn.phase ({tool}, or {} while it thinks; none while text comes in),
   *  and what it says about its work, as {note} among turn.reads. An answer comes as pieces of a block (delta), whole blocks
   *  (message, which stands for the pieces before it) or both. A short text before a call of a tool is about the work and not the
   *  answer; a longer one stays where the user read it. The end gives the last word back where nothing came after it. */
  const NOTE = 400;
  function followText(turn) {
    const blocks = [];
    let open = "";
    return ({type, text = "", tool}) => {
      const calls = type === "tool_start" || type === "phase" && tool != null;
      if (type === "phase") turn.phase = tool == null ? {} : {tool}; else if (/^tool_/.test(type) || text) turn.phase = type === "delta" ? null : {};
      if (type === "final" && (blocks.length || open)) return;
      if (type === "delta") open += text;
      else if (text || calls || type === "end") { const block = (text || open).trim(); if (block) blocks.push(block); open = ""; }
      if (calls) for (const note of blocks.filter(block => block.length <= NOTE)) { turn.reads.push({note, state: "done"}); blocks.splice(blocks.indexOf(note), 1); }
      if (type === "end" && !blocks.length) { const at = turn.reads.findLastIndex(r => r.note); if (at >= 0) blocks.push(turn.reads.splice(at, 1)[0].note); }
      turn.streamText = [...blocks, open.trim()].filter(Boolean).join("\n\n");
    };
  }

  function detectStderrIssue(text) {
    const code = classifyMessage(text);
    if (!code) return null;
    // The line that says it, not a warning that a CLI printed before it.
    const lines = String(text).split(/\r?\n/).map(s => s.trim()).filter(Boolean), line = lines.find(classifyMessage) || lines[0];
    return {code, message: line.slice(0, 240)};
  }

  /**
   * Pure headless exit-outcome classifier for local CLI turns.
   * A crashed, timed-out or cancelled turn never comes out as "answered". What it had drafted is suggested all the same, and
   * never applied by itself (settleTurn in ai-ui.js).
   */
  function resolveLocalTurnOutcome({exitEv, streamError, stderrBuf = "", text = "", hasStaged = false, drew = false, acpDone = false, loginCmd = ""}) {
    const stderrIssue = detectStderrIssue(stderrBuf);
    const crashed = !acpDone && ((exitEv?.code != null && exitEv.code !== 0) || exitEv?.signal != null);
    if (exitEv?.timedOut) {
      return {ok: false, code: "timeout", detail: "The local CLI reached its " + exitEv.timedOut + " timeout."};
    }
    if (streamError) { // it is why Waffle ended the program, where it did
      return {ok: false, code: streamError.code || "provider_failed", detail: streamError.message, loginCmd};
    }
    if (exitEv?.cancelled && !acpDone) {
      return {ok: false, code: "cancelled"};
    }
    if (crashed) {
      // A program that ends in error may have said why in its answer.
      const issue = stderrIssue || detectStderrIssue(text), code = issue?.code || "provider_failed";
      const detail = issue?.message || String(stderrBuf).trim().slice(0, 240)
        || (exitEv.signal != null ? ("CLI terminated by signal " + exitEv.signal + ".") : ("CLI exited with code " + exitEv.code + "."));
      return {ok: false, code, detail, ...(code === "auth_required" ? {loginCmd} : {})};
    }
    const cleanText = String(text || "").trim();
    if (!cleanText && !hasStaged && stderrIssue) {
      return {ok: false, code: stderrIssue.code, detail: stderrIssue.message, loginCmd};
    }
    if (!cleanText && !hasStaged && !drew) return {ok: false, code: "no_answer"};
    return {
      ok: true,
      text: cleanText || (hasStaged ? "Staged suggested changes for review." : ""),
      truncated: !!exitEv?.truncated
    };
  }

  function mcpSnippet({platform = "macos", mcpServerPath = ""} = {}) {
    const cmd = platform === "windows" ? "python" : "python3";
    const script = mcpServerPath || (platform === "windows" ? "C:\\Path\\To\\Waffle\\mcp\\server.py" : "/path/to/waffle/mcp/server.py");
    return JSON.stringify({mcpServers: {waffle: {command: cmd, args: [script]}}}, null, 2);
  }

  return Object.freeze({
    list, get, candidatePaths, composePrompt, buildTurnSpec,
    buildAcpInit, buildAcpNewSession, buildAcpPrompt, evaluateAcpPermission, buildAcpPermissionReply,
    parseLine, watchCalls, noteCall, endCall, followText, classifyMessage, detectStderrIssue, resolveLocalTurnOutcome, mcpSnippet
  });
})();
