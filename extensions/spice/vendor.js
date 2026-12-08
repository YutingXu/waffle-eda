"use strict";
// Vendor SPICE model import, security sanitiser, dialect normaliser (PSpice / LTspice / HSPICE / ngspice)
// and pin-comment hint extractor (docs/design/spice-models.md §7, §8).
// DOM-free and dependency-free: runs in the SPICE extension worker, Node/JSC tests, and browser UI.
(function () {
  const LIMITS = {bytes: 4 * 1024 * 1024, cards: 10000, subckts: 500, lines: 120000};

  // Detect encrypted vendor models (refused cleanly; never attempts decryption).
  function detectEncrypted(text) {
    const s = String(text ?? "");
    if (/\$CDNENCSTART\b/i.test(s)) return {vendor: "PSpice", marker: "$CDNENCSTART"};
    if (/\*\s*LTspice\s+Encrypted/i.test(s) || /^\*+\s*Begin:\s*(?:\r?\n)[0-9a-fA-F\s]{40,}/m.test(s)) return {vendor: "LTspice", marker: "LTspice encrypted block"};
    if (/\bmetaencrypt\b|\.(?:prot|protect)\s+freelist\b/i.test(s)) return {vendor: "HSPICE", marker: "HSPICE encrypted block"};
    // Binary payload check (NUL or high ratio of non-printable control bytes).
    let ctrl = 0;
    const sample = Math.min(s.length, 4096);
    for (let i = 0; i < sample; i++) {
      const c = s.charCodeAt(i);
      if (c === 0) return {vendor: "Binary", marker: "NUL byte"};
      if (c < 9 || (c > 13 && c < 32)) ctrl++;
    }
    if (sample > 32 && ctrl / sample > 0.05) return {vendor: "Binary", marker: "binary content"};
    return null;
  }

  // Shared sandbox card-stripping denylist used by both vendor import and ngspice-wasm.
  const FORBIDDEN_CARD = /^\.(?:control|endc|include|inc|lib|osdi|hdl|verilog|csdf)\b|^\s*(?:shell|source|codemodel|pre_osdi|osdi|wrdata|write|print|plot)\b/i;

  function uniqueSymbolPins(symbolPins) {
    const out = [], seen = new Set();
    for (const p of symbolPins || []) {
      const num = String(p?.number ?? "").trim();
      if (!num || seen.has(num)) continue;
      seen.add(num);
      out.push({
        ...p,
        number: num,
        name: String(p?.name ?? "").trim(),
        fn: String(p?.fn ?? "").trim(),
        x: Number(p?.x) || 0,
        y: Number(p?.y) || 0,
        noConnect: !!p?.noConnect
      });
    }
    return out;
  }

  function sha256Hex(str) {
    if (globalThis.WaffleSHA256?.text) return globalThis.WaffleSHA256.text(str);
    try { if (typeof require === "function") return require("node:crypto").createHash("sha256").update(String(str ?? "")).digest("hex"); } catch {}
    return "";
  }

  // Extract vendor pin-order comments immediately preceding a .subckt card.
  // Recognizes patterns like:
  //   * connections:      non-inverting input
  //   *                   | inverting input
  //   *                   | | positive power supply
  //   *                   | | | negative power supply
  //   *                   | | | | output
  //   * .subckt OPA333    1 2 3 4 5
  // or: * PINOUT: 1=IN+ 2=IN- 3=OUT  /  * Pin order: IN+ IN- VCC VEE OUT
  function extractCommentHints(commentLines, ports) {
    const hints = {};
    if (!commentLines.length || !ports.length) return hints;
    const pipeLabels = [];
    for (const raw of commentLines) {
      const line = raw.replace(/^\*+\s*/, "").trim();
      if (!line) continue;
      // 1. Explicit key=desc pairs: "1=IN+ 2=IN- 3=OUT" or "pin 1: non-inverting input"
      for (const m of line.matchAll(/\b([A-Za-z0-9_]+)\s*[:=]\s*([^,;|]+)/g)) {
        const key = m[1].trim(), desc = m[2].trim();
        if (ports.some(p => p.toUpperCase() === key.toUpperCase()) && desc.length <= 64 && !/^connections?$/i.test(key)) {
          hints[key] = desc;
        }
      }
      // 2. PSpice/TI vertical-bar connection ladder
      const connM = /^connections?\s*:\s*(.+)$/i.exec(line);
      if (connM) { pipeLabels.push(connM[1].trim()); continue; }
      if (pipeLabels.length) {
        const barM = /^(?:\|\s*)+(.+)$/.exec(line);
        if (barM) {
          const text = barM[1].replace(/^\|\s*/, "").trim();
          if (text && !/^\.subckt\b/i.test(text) && !/^[-=_]+$/.test(text)) pipeLabels.push(text);
        }
      }
      // 3. Inline "pin order: A, B, C"
      const ordM = /^(?:pin\s*order|pins?|nodes?)\s*:\s*(.+)$/i.exec(line);
      if (ordM) {
        const parts = ordM[1].split(/[\s,|/]+/).filter(Boolean);
        if (parts.length === ports.length) ports.forEach((p, idx) => { if (!hints[p]) hints[p] = parts[idx]; });
      }
    }
    if (pipeLabels.length === ports.length) {
      ports.forEach((p, idx) => { if (!hints[p]) hints[p] = pipeLabels[idx]; });
    }
    return hints;
  }

  // Canonical role aliases for comment hint text -> standard pin role tokens.
  const COMMENT_ROLE_PATTERNS = [
    [/non[- ]?inv(?:erting)?(?:\s+in(?:put)?)?|\+in\b|inp\b/i, "IN+"],
    [/\binv(?:erting)?(?:\s+in(?:put)?)?|-in\b|inn\b/i, "IN-"],
    [/pos(?:itive)?\s*(?:power|supply|rail)|vcc|vdd|\bv\+/i, "V+"],
    [/neg(?:ative)?\s*(?:power|supply|rail)|vee|vss|\bv-|ground|\bgnd\b/i, "V-"],
    [/\b(?:v?out(?:put)?)\b/i, "OUT"],
    [/\bdrain\b/i, "D"],
    [/\bgate\b/i, "G"],
    [/\bsource\b/i, "S"],
    [/\b(?:bulk|substrate)\b/i, "B"],
    [/\bcollector\b/i, "C"],
    [/\bbase\b/i, "B"],
    [/\bemitter\b/i, "E"],
    [/\banode\b/i, "A"],
    [/\bcathode\b/i, "K"],
    [/\b(?:enable|shutdown|shdn)\b/i, "EN"],
    [/\b(?:feedback|fb)\b/i, "FB"]
  ];

  function roleFromComment(text) {
    const s = String(text || "").trim();
    if (!s) return null;
    for (const [re, role] of COMMENT_ROLE_PATTERNS) if (re.test(s)) return role;
    return null;
  }

  const SYNONYM_GROUPS = [
    ["IN+", "+IN", "INP", "NONINV", "VIN+", "VP_IN", "PLUS", "VIP"],
    ["IN-", "-IN", "INN", "INV", "VIN-", "VN_IN", "MINUS"],
    ["OUT", "VOUT", "OUTPUT", "VO", "O", "OUTA"],
    ["VCC", "VDD", "V+", "VP", "VS+", "VPOS", "PWR", "VDDP", "AVDD", "DVDD", "VIN"],
    ["VEE", "VSS", "V-", "VN", "VS-", "VNEG", "GND", "AGND", "DGND", "0"],
    ["D", "DRAIN"], ["G", "GATE"], ["S", "SOURCE"], ["B", "BULK", "SUB", "SUBSTRATE"],
    ["C", "COLLECTOR"], ["BASE"], ["E", "EMITTER"],
    ["A", "ANODE", "POS"], ["K", "CATHODE", "NEG"],
    ["EN", "ENABLE", "SHDN", "SHUTDOWN", "CE"], ["FB", "FEEDBACK", "ADJ", "SENSE"]
  ];
  const normTok = s => String(s ?? "").trim().toUpperCase().replace(/[−–]/g, "-").replace(/^[~!/]|[~!#]$/g, "").replace(/\s+/g, "");
  const synGroup = tok => {
    const t = normTok(tok);
    return SYNONYM_GROUPS.findIndex(g => g.includes(t));
  };

  // Four-step pin auto-mapper: exact name -> synonym -> vendor comment hint -> pin number -> positional.
  function suggestPinMap(symbolPins, ports, commentHints = {}) {
    const uniquePins = uniqueSymbolPins(symbolPins);
    const list = (ports || []).map(x => String(x ?? "").trim()).filter(Boolean);
    const map = {}, usedPins = new Set(), usedPorts = new Set(), reasons = {};
    const bind = (pin, port, reason) => { map[pin.number] = port; usedPins.add(pin.number); usedPorts.add(port); reasons[pin.number] = reason; };
    const pinToks = p => [p.name, p.fn].filter(Boolean);

    const pass = (reason, match) => {
      for (const port of list) {
        if (usedPorts.has(port)) continue;
        const hit = uniquePins.find(p => !usedPins.has(p.number) && match(p, port));
        if (hit) bind(hit, port, reason);
      }
    };
    pass("name", (p, port) => { const np = normTok(port); return pinToks(p).some(t => normTok(t) === np); });
    pass("synonym", (p, port) => { const sg = synGroup(port); return sg >= 0 && pinToks(p).some(t => synGroup(t) === sg); });
    pass("comment", (p, port) => {
      const hint = commentHints[port]; if (!hint) return false;
      const role = roleFromComment(hint) || hint, rg = synGroup(role), nr = normTok(role);
      return pinToks(p).some(t => normTok(t) === nr || (rg >= 0 && synGroup(t) === rg));
    });
    pass("number", (p, port) => normTok(p.number) === normTok(port));
    // 5. Positional fallback when remaining counts match
    const remPins = uniquePins.filter(p => !usedPins.has(p.number) && !p.noConnect);
    const remPorts = list.filter(port => !usedPorts.has(port));
    if (remPins.length === remPorts.length) {
      remPins.forEach((p, i) => bind(p, remPorts[i], "positional"));
    }
    return {pinMap: map, reasons};
  }

  const failRes = (error, extra = {}) => ({ok: false, error, subckts: [], models: [], rewrites: [], warnings: [], stripped: [], unsupported: [], ...extra});
  const stripBraces = s => { s = s.trim(); return /^\{[^]*\}$/.test(s) ? s.slice(1, -1).trim() : s; };

  // Parse, sanitise and dialect-normalise a vendor SPICE model file.
  function importText(rawText, options = {}) {
    const raw = String(rawText ?? "");
    if (!raw.trim()) return failRes("SPICE model text is empty.");
    if (raw.length > LIMITS.bytes) return failRes("SPICE model file exceeds the 4 MB limit.");
    const enc = detectEncrypted(raw);
    if (enc) return failRes("This model is encrypted for " + enc.vendor + " and can only run there. Use a generic model instead.", {encrypted: true, vendor: enc.vendor, marker: enc.marker, suggestGeneric: true});

    const rawLines = raw.replace(/\r\n?/g, "\n").split("\n");
    if (rawLines.length > LIMITS.lines) return failRes("SPICE model exceeds " + LIMITS.lines + " lines.");

    const rewrites = [], warnings = [], stripped = [], unsupported = [];
    let dialectScore = {pspice: 0, ltspice: 0, hspice: 0};
    let needsFullEngine = false;
    let inControl = false;

    // Step 1: Join continuations while tracking comments before .subckt cards.
    const cards = [];
    let commentBuf = [];
    for (let idx = 0; idx < rawLines.length; idx++) {
      let line = rawLines[idx];
      const tr = line.trim();
      if (!tr) { continue; }
      if (tr.startsWith("*")) { commentBuf.push(tr); continue; }
      // HSPICE $ end-of-line comments (preserve PSpice global nodes $G_*, $D_*, $N_* and $CDN markers)
      if (/\s\$(?![GDN]_|CDN)/i.test(line)) {
        dialectScore.hspice++;
        line = line.replace(/\s\$(?![GDN]_|CDN).*$/i, "");
      }
      // Strip ; comments
      const semi = line.indexOf(";");
      if (semi >= 0) line = line.slice(0, semi);
      const cl = line.trim();
      if (!cl) continue;
      if (cl.startsWith("+") && cards.length) {
        cards[cards.length - 1].text += " " + cl.slice(1).trim();
      } else {
        cards.push({line: idx + 1, text: cl, comments: commentBuf});
        commentBuf = [];
      }
    }

    // Step 2: Sanitise & dialect-rewrite cards.
    const outLines = [];
    const subckts = [], models = [];
    let currentSub = null, subCards = 0, extraIdx = 0;

    for (const c of cards) {
      let t = c.text;
      const first = t.split(/\s+/)[0], cmd = first.toLowerCase();

      // Security: strip .control blocks and filesystem/executable cards (shared denylist with ngspice-wasm).
      if (cmd === ".control") { inControl = true; stripped.push({line: c.line, card: ".control"}); continue; }
      if (cmd === ".endc") { inControl = false; continue; }
      if (inControl) continue;
      if (cmd === ".protect" || cmd === ".unprotect" || cmd === ".prot" || cmd === ".unprot") {
        dialectScore.hspice++;
        rewrites.push({line: c.line, from: cmd, to: "(stripped)", note: "HSPICE protection marker removed"});
        continue;
      }
      if (cmd === ".machine" || cmd === ".endmachine") {
        dialectScore.ltspice++;
        unsupported.push({line: c.line, construct: cmd, note: "LTspice state machines are unsupported; use a generic model"});
        continue;
      }
      if (FORBIDDEN_CARD.test(t)) {
        stripped.push({line: c.line, card: first});
        warnings.push("Line " + c.line + ": " + first + " was stripped for sandbox safety.");
        continue;
      }

      if (cmd === ".subckt") {
        if (subckts.length >= LIMITS.subckts) { warnings.push("Subcircuit count limit reached."); continue; }
        const m = /^\.subckt\s+(\S+)(.*)$/i.exec(t);
        if (m) {
          const name = m[1], tail = m[2].trim(), rest = [];
          let i = 0;
          const readWord = () => {
            while (i < tail.length && /\s/.test(tail[i])) i++;
            let tok = "";
            while (i < tail.length && !/\s/.test(tail[i])) {
              if (tail[i] === "{") { let d = 0; do { d += (tail[i] === "{") - (tail[i] === "}"); tok += tail[i++]; } while (i < tail.length && d > 0); }
              else if (tail[i] === "'") { const e = tail.indexOf("'", i + 1), stop = e < 0 ? tail.length : e + 1; tok += tail.slice(i, stop); i = stop; }
              else tok += tail[i++];
            }
            return tok;
          };
          for (let tok; (tok = readWord()); ) {
            if (tok === "=" && rest.length) rest[rest.length - 1] += "=" + readWord();
            else if (tok.endsWith("=") && i < tail.length) rest.push(tok + readWord());
            else rest.push(tok);
          }
          const ports = [], params = {};
          let inParams = false;
          for (const tok of rest) {
            if (/^params:?$/i.test(tok)) { dialectScore.pspice++; inParams = true; continue; }
            if (inParams || tok.includes("=")) {
              const eq = /^(\w+)\s*=\s*(.+)$/.exec(tok);
              if (eq) params[eq[1]] = eq[2];
            } else ports.push(tok);
          }
          const commentHints = extractCommentHints(c.comments, ports);
          currentSub = {name, ports, params, commentHints, line: c.line};
          subckts.push(currentSub);
          subCards = 0;
        }
        outLines.push(t);
        continue;
      }
      if (cmd === ".ends") { currentSub = null; outLines.push(t); continue; }
      if (currentSub && ++subCards > LIMITS.cards) {
        return failRes("Subcircuit " + currentSub.name + " exceeds " + LIMITS.cards + " cards.", {subckts, models, rewrites, warnings, stripped, unsupported});
      }

      if (cmd === ".model") {
        const mm = /^\.model\s+(\S+)\s+([A-Za-z0-9_]+)(.*)$/i.exec(t);
        if (mm) {
          const mName = mm[1], mType = mm[2].toUpperCase(), rest = mm[3] || "";
          if (mType === "VSWITCH" || mType === "ISWITCH") {
            dialectScore.pspice++;
            const mapped = mType === "VSWITCH" ? "SW" : "CSW";
            t = ".model " + mName + " " + mapped + rest;
            rewrites.push({line: c.line, from: mType, to: mapped, note: "PSpice " + mType + " mapped to " + mapped});
            models.push({name: mName, type: mapped, originalType: mType});
          } else if (mType === "VDMOS") {
            dialectScore.ltspice++;
            needsFullEngine = true;
            models.push({name: mName, type: mType});
            warnings.push("Line " + c.line + ": LTspice VDMOS model " + mName + " uses the Full engine (or fallback NMOS).");
          } else {
            models.push({name: mName, type: mType});
          }
        }
        outLines.push(t);
        continue;
      }

      // PSpice E/G VALUE={...} or TABLE {expr} = (x1,y1)... -> B-source V=... / I=...
      const valM = /^([EG]\S*)\s+(\S+)\s+(\S+)\s+VALUE\s*=\s*(.+)$/i.exec(t);
      const tabM = !valM && /^([EG]\S*)\s+(\S+)\s+(\S+)\s+TABLE\s+(\{[^}]+\}|\S+)\s*=?\s*(.+)$/i.exec(t);
      if (valM || tabM) {
        const m = valM || tabM, nums = tabM && tabM[5].replace(/[(),]/g, " ").trim().split(/\s+/).filter(Boolean);
        if (valM || (nums.length >= 2 && nums.length % 2 === 0)) {
          dialectScore.pspice++;
          const bName = "B" + m[1], kind = m[1][0].toUpperCase() === "E" ? "V=" : "I=";
          const expr = valM ? stripBraces(valM[4]) : "table(" + stripBraces(tabM[4]) + "," + nums.join(",") + ")";
          rewrites.push({line: c.line, from: m[1] + (valM ? " VALUE=..." : " TABLE"), to: bName, note: valM ? "PSpice VALUE={} rewritten to B-source" : "PSpice TABLE rewritten to B-source table()"});
          outLines.push(bName + " " + m[2] + " " + m[3] + " " + kind + "{" + expr + "}");
          continue;
        }
      }

      // PSpice LAPLACE / FREQ -> flag Full engine
      if (/^[EG]\S*\s+.*\b(LAPLACE|FREQ)\b/i.test(t)) {
        dialectScore.pspice++;
        needsFullEngine = true;
        warnings.push("Line " + c.line + ": " + first + " uses LAPLACE/FREQ (requires ngspice engine).");
      }

      // LTspice A-devices (digital primitives) -> flag unsupported
      if (/^A\S*\s+/i.test(t)) {
        dialectScore.ltspice++;
        unsupported.push({line: c.line, construct: first, note: "LTspice A-device is unsupported; use Waffle's generic logic template"});
        warnings.push("Line " + c.line + ": LTspice A-device " + first + " is unsupported.");
        continue;
      }

      // LTspice C/L/V inline Rser/Lser/Cpar -> explicit elements
      const ltPar = /^([CLV]\S*)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/i.exec(t);
      if (ltPar && /\b(rser|lser|cpar)\s*=/i.test(ltPar[5])) {
        dialectScore.ltspice++;
        const [, eName, n1, n2, val, rest] = ltPar;
        const cparM = /\bcpar\s*=\s*(\S+)/i.exec(rest);
        const restClean = rest.replace(/\b(?:rser|lser|cpar)\s*=\s*\S+/gi, "").trim();
        let inner = n1;
        for (const [key, pfx, tag, what] of [["Rser", "R", "rs", "resistor"], ["Lser", "L", "ls", "inductor"]]) {
          const pm = new RegExp("\\b" + key + "\\s*=\\s*(\\S+)", "i").exec(rest);
          if (!pm) continue;
          const next = eName + "#" + tag + (++extraIdx);
          outLines.push(pfx + eName + "_ser " + inner + " " + next + " " + pm[1]);
          rewrites.push({line: c.line, from: eName + " " + key + "=" + pm[1], to: pfx + eName + "_ser", note: "LTspice " + key + " expanded to explicit " + what});
          inner = next;
        }
        outLines.push(eName + " " + inner + " " + n2 + " " + val + (restClean ? " " + restClean : ""));
        if (cparM) {
          outLines.push("C" + eName + "_par " + n1 + " " + n2 + " " + cparM[1]);
          rewrites.push({line: c.line, from: eName + " Cpar=" + cparM[1], to: "C" + eName + "_par", note: "LTspice Cpar expanded to explicit capacitor"});
        }
        continue;
      }

      outLines.push(t);
    }

    const topDialect = Object.entries(dialectScore).sort((a, b) => b[1] - a[1])[0];
    const dialect = topDialect[1] > 0 ? topDialect[0] : "spice";
    const text = outLines.join("\n") + (outLines.length ? "\n" : "");
    return {
      ok: true,
      encrypted: false,
      dialect,
      engine: needsFullEngine ? "ngspice-wasm" : "builtin",
      sha256: options.hash === false ? "" : sha256Hex(raw),
      file: options.file || "",
      subckts,
      models,
      firstSubckt: subckts[0] || null,
      firstModel: models[0] || null,
      rewrites,
      warnings,
      stripped,
      unsupported,
      text
    };
  }

  // Parse KiCad 7+ Sim.Pins pair syntax: "1=+ 2=- 3=out" or "1:in 2:out" -> { "1": "+", "2": "-", "3": "out" }
  function parseKicadSimPins(spec) {
    const s = String(spec || "").trim();
    if (!s || !/[=:]/.test(s)) return null;
    const map = {};
    for (const tok of s.split(/[\s,;]+/).filter(Boolean)) {
      const m = /^([^=:]+)[=:](.+)$/.exec(tok);
      if (!m) return null;
      map[m[1].trim()] = m[2].trim();
    }
    return Object.keys(map).length ? map : null;
  }

  const api = {importText, detectEncrypted, extractCommentHints, suggestPinMap, uniqueSymbolPins, parseKicadSimPins, sha256Hex, FORBIDDEN_CARD, LIMITS};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSpiceVendor = api;
})();
