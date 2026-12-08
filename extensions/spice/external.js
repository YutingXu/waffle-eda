"use strict";
// The native runner supplies a working directory, not an OS filesystem jail. Only a
// self-contained circuit crosses that boundary. Never forward a project path or a control deck.
const Raw = require("./raw.js"), X = require("./export.js"), S = require("./spice.js"), EX = require("./expr.js"), Vendor = require("./vendor.js");
const IDENT = /^[A-Za-z0-9_][\w.+#-]*$/;
const numeric = word => Number.isFinite(S.num(word));
const safeExpr = (s, funcs) => { if (/[$\\;`"']/.test(s)) return false; try { EX.parse(EX.unquote(s), {funcs}); return true; } catch { return false; } };
const param = (word, funcs) => numeric(word) || (/^\{[^]+\}$/.test(word) && safeExpr(word, funcs));
const assignment = (word, funcs) => { const pair = /^[A-Za-z_]\w*=(.+)$/.exec(word); return !!pair && param(pair[1], funcs); };
const ID_COUNT = {R: 2, C: 2, L: 2, E: 4, G: 4, F: 3, H: 3, D: 3, J: 4, M: 5, S: 5, W: 4};

function checkCard(line, funcs) {
  const [name = "", ...args] = Vendor.splitTokens(line, {stripParens: true}), card = name.toLowerCase();
  if (card === ".model") return IDENT.test(args[0]) && /^(d|npn|pnp|nmos|pmos|vdmos|njf|pjf|sw|csw|vswitch|iswitch)$/i.test(args[1]) && args.slice(2).every(w => assignment(w, funcs));
  if (card === ".param") {
    if (/[$\\;`"']/.test(line)) return false;
    const items = Vendor.splitTokens(line.replace(/^\.param\s+/i, ""), {keepParens: true});
    return items.length > 0 && items.every(w => { const m = /^[A-Za-z_]\w*=(.+)$/.exec(w); return !!m && safeExpr(m[1], funcs); });
  }
  if (card === ".temp") return args.length > 0 && args.every(numeric);
  if (card === ".four") return args.length >= 2 && numeric(args[0]) && !/[$\\;`"']/.test(line);
  if (/^\.(?:step|meas|measure|func)$/.test(card)) return args.length >= (card === ".step" ? 3 : 2) && !/[$\\;`"']/.test(line);
  if (card === ".subckt") return args.length >= 2 && args.every(w => IDENT.test(w) || assignment(w, funcs) || /^params:$/i.test(w));
  if (card === ".ends") return args.length <= 1 && args.every(w => IDENT.test(w));
  if (card === ".ic") return /^\.ic(?:\s*,?\s*v\([\w.+#-]+\)\s*=\s*[\w.+-]+)+$/i.test(line);
  if (!IDENT.test(name)) return false;
  const kind = name[0].toUpperCase();
  if (kind === "B") {
    const m = /^(\S+)\s+(\S+)\s+(\S+)\s+([VIQ])\s*=\s*(.*)$/i.exec(line);
    return !!m && IDENT.test(m[2]) && IDENT.test(m[3]) && safeExpr(m[5], funcs);
  }
  if (kind === "K") return args.length >= 3 && args.slice(0, -1).every(w => IDENT.test(w)) && param(args[args.length - 1], funcs);
  if ("VI".includes(kind)) return args.slice(0, 2).every(w => IDENT.test(w)) && args.length >= 3 && args.slice(2).every(w => param(w, funcs) || /^(dc|ac|pulse|pwl|sin|sine|exp|sffm)$/i.test(w));
  if (kind === "X") return args.length >= 2 && args.every(w => IDENT.test(w) || assignment(w, funcs));
  const count = kind === "Q" ? (args.length >= 5 && IDENT.test(args[4]) && !numeric(args[4]) ? 5 : 4) : ID_COUNT[kind];
  return count != null && args.length >= count && args.slice(0, count).every(w => IDENT.test(w)) && args.slice(count).every(w => param(w, funcs) || assignment(w, funcs) || /^(off|noiseless)$/i.test(w));
}

function deckFor(text, analysis, engine) {
  const analysisLine = X.analysisCard(analysis.type === "tran" ? {...analysis, tmax: analysis.tmax || analysis.tstep} : analysis);
  const words = analysisLine.split(/\s+/), isSrc = s => typeof s === "string" && IDENT.test(s) && /^[vi]/i.test(s);
  if (analysis.type === "dc" && !isSrc(analysis.source) ||
      (analysis.type === "ac" || analysis.type === "noise") && !["lin", "oct", "dec"].includes(analysis.sweep || "dec") ||
      analysis.type === "noise" && (!isSrc(analysis.source) || typeof analysis.outPos !== "string" || !IDENT.test(analysis.outPos) ||
        (analysis.outNeg != null && analysis.outNeg !== "" && (typeof analysis.outNeg !== "string" || !IDENT.test(analysis.outNeg)))) ||
      Vendor.CTRL_RE.test(analysisLine) || /[\r\n]/.test(analysisLine) ||
      !words.slice(({op: 1, ac: 2, dc: 2, tran: 1, noise: 4})[analysis.type]).every(w => numeric(w) || w === "uic"))
    throw Error("Invalid external analysis settings.");
  const {cards} = Vendor.joinCards(text, {skipTitle: true, stripSemi: true, checkCtrl: true});
  const funcs = {};
  for (const {text: line} of cards) {
    const fm = /^\.func\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=?\s*(.+)$/i.exec(line);
    if (fm) funcs[fm[1].toLowerCase()] = {name: fm[1].toLowerCase(), args: fm[2].split(",").map(s => s.trim().toLowerCase()).filter(Boolean), body: fm[3]};
  }
  const deck = ["* Waffle SPICE test bench"];
  for (const {text: line} of cards) {
    const name = line.split(/\s+/)[0];
    if (/^\.(op|dc|tran|ac|noise|probe|save|end)$/i.test(name)) continue;
    if (!checkCard(line, funcs)) throw Error("External benches require self-contained device and model cards. Unsupported card: " + name.slice(0, 80) + ".");
    deck.push(line);
  }
  if (engine === "ltspice") deck.push(".options plotwinsize=0");
  if (analysis.type === "tran" && analysis.method === "be") deck.push(".options method=gear maxord=1");
  deck.push(analysisLine, ".end");
  return deck.join("\n") + "\n";
}

const fatal = /^\s*(?:fatal\b|error\b|.*\bfatal error\b|unknown (?:device|subcircuit|parameter)|(?:could not|cannot|can't) (?:open|find|resolve)|missing (?:model|node)|.*simulation (?:failed|aborted)|.*time\s?step too small)|:\s*error\b|\bdeck\.cir\(\d+\):\s*(?!warning\b)\S/im;
function diagnostic(text, failed) {
  const lines = text.split(/\r?\n/), first = lines.findIndex(l => fatal.test(l));
  if (first < 0 && !failed) return "";
  const from = first >= 0 ? first : Math.max(0, lines.length - 8);
  return lines.slice(from, from + 8).join("\n").trim().slice(0, 1200);
}

function involved(message, deck, design) {
  const lines = deck.split("\n"), context = [message], models = new Set();
  for (const line of lines) { const def = /^\.(?:model|subckt)\s+(\S+)/i.exec(line); if (def) models.add(def[1].toLowerCase()); }
  for (const m of message.matchAll(/\bline\s*(?:no\.?)?\s*[:#]?\s*(\d+)|\bdeck\.cir\((\d+)\)/gi)) {
    const index = Number(m[1] || m[2]) - 1;
    if (!lines[index]) continue;
    context.push(lines[index]);
    for (let i = index; i >= 0; i--) {
      if (/^\.ends\b/i.test(lines[i])) break;
      if (/^\.subckt\s/i.test(lines[i])) { context.push(lines[i].split(/\s+/)[1]); break; }
    }
  }
  const names = new Set((context.join(" ").toLowerCase().match(/[\w.+#-]+/g) || []).flatMap(t => [t.replace(/^\.+|\.+$/g, ""), ...t.split(".")]));
  const refs = new Set();
  for (const e of design?.elements || []) {
    const words = e.line.toLowerCase().split(/\s+/);
    if (names.has(words[0]) || names.has(String(e.ref).toLowerCase()) || words.some(w => models.has(w) && names.has(w))) refs.add(e.ref);
  }
  return [...refs];
}

async function run(api, engine, text, analysis, design) {
  if (engine !== "ltspice" && engine !== "ngspice") throw Error("Unknown SPICE engine.");
  let deck = text;
  try {
    deck = deckFor(text, analysis, engine);
    const args = engine === "ngspice" ? ["-n", "-b", "-r", "deck.raw", "deck.cir"] : ["-b", "deck.cir"];
    const result = await api.external.run(engine, {args, files: {"deck.cir": deck},
      outputs: engine === "ltspice" ? ["deck.raw", "deck.log"] : ["deck.raw"], encoding: "binary", timeoutMs: 60000});
    if (result.cancelled) throw Error("Simulation cancelled.");
    if (result.timedOut) throw Error("Simulation timed out.");
    if (result.truncated) throw Error("Simulation output exceeded the size limit. Use fewer points or a shorter analysis.");
    const file = name => result.files.find(f => f.name.toLowerCase() === name)?.bytes;
    const raw = file("deck.raw"), log = file("deck.log");
    const output = [log && Raw.decode(new Uint8Array(log)), result.stderr, result.stdout].filter(Boolean).join("\n");
    const failed = result.exitCode !== 0 || !raw, detail = diagnostic(output, failed);
    if (failed || detail) throw Error(detail || (result.exitCode === 0 ? "No rawfile was produced." : "The simulator exited with " + (result.signal ? "signal " + result.signal : "code " + result.exitCode) + "."));
    const res = Raw.parse(raw, engine, analysis, design);
    res.stats.ms = result.durationMs;
    res.warnings = output.split(/\r?\n/).filter(l => /^\s*warning\b/i.test(l)).slice(0, 40);
    return res;
  } catch (err) {
    const error = Error((engine === "ltspice" ? "LTspice" : "ngspice") + ": " + err.message);
    error.refs = involved(err.message, deck, design);
    throw error;
  }
}

module.exports = {run};
