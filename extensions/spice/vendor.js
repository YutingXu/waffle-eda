"use strict";
// Vendor SPICE model import, security sanitiser, dialect normaliser (PSpice / LTspice / HSPICE / ngspice)
// and pin-comment hint extractor (docs/design/spice-models.md §7, §8).
// DOM-free and dependency-free: runs in the SPICE extension worker, Node/JSC tests, and browser UI.
(function () {
  const LIMITS = {bytes: 4 * 1024 * 1024, cards: 10000, subckts: 500, lines: 120000};
  const CTRL_RE = /[\u0000-\u0008\u000b-\u001f\u007f\u0085\u2028\u2029]/;
  // Shared sandbox card-stripping denylist used by both vendor import and ngspice-wasm.
  const FORBIDDEN_CARD = /^\.(?:control|endc|include|inc|lib|osdi|hdl|verilog|csdf)\b|^\s*(?:shell|source|codemodel|pre_osdi|osdi|wrdata|write|print|plot)\b/i;

  // Detect encrypted vendor models (refused cleanly; never attempts decryption).
  function detectEncrypted(text) {
    const s = String(text ?? "");
    if (/\$CDNENCSTART\b/i.test(s)) return {vendor: "PSpice", marker: "$CDNENCSTART"};
    if (/\*\s*LTspice\s+Encrypted/i.test(s) || /^\*+\s*Begin:\s*(?:\r?\n)[0-9a-fA-F\s]{40,}/m.test(s)) return {vendor: "LTspice", marker: "LTspice encrypted block"};
    if (/\bmetaencrypt\b|\.(?:prot|protect)\s+freelist\b/i.test(s)) return {vendor: "HSPICE", marker: "HSPICE encrypted block"};
    if (s.indexOf("\0") >= 0) return {vendor: "Binary", marker: "NUL byte"};
    let ctrl = 0;
    const sample = Math.min(s.length, 4096);
    for (let i = 0; i < sample; i++) {
      const c = s.charCodeAt(i);
      if (c < 9 || (c > 13 && c < 32)) ctrl++;
    }
    return sample > 32 && ctrl / sample > 0.05 ? {vendor: "Binary", marker: "binary content"} : null;
  }

  // Shared SPICE line continuation & comment helper (used by vendor.js, ngspice-wasm.js, external.js).
  function joinCards(text, opts = {}) {
    const rawLines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const title = rawLines[0] || "";
    if (opts.checkTitleCtrl && CTRL_RE.test(title)) throw Error("Invalid control character in SPICE deck.");
    const cards = [];
    let commentBuf = [], hspiceComments = 0;
    for (let idx = opts.skipTitle ? 1 : 0; idx < rawLines.length; idx++) {
      let line = rawLines[idx];
      if (opts.checkCtrl && !opts.stripSemi && CTRL_RE.test(line)) throw Error("Invalid control character in SPICE deck.");
      const tr = line.trim();
      if (!tr) continue;
      if (tr.startsWith("*")) { if (opts.keepComments) commentBuf.push(tr); continue; }
      if (opts.hspiceDollar && /\s\$(?![GDN]_|CDN)/i.test(line)) { hspiceComments++; line = line.replace(/\s\$(?![GDN]_|CDN).*$/i, ""); }
      if (opts.stripSemi) { const semi = line.indexOf(";"); if (semi >= 0) line = line.slice(0, semi); }
      const cl = line.trim();
      if (!cl) continue;
      if (opts.checkCtrl && opts.stripSemi && CTRL_RE.test(cl)) throw Error("Invalid control character in SPICE deck.");
      if (cl.startsWith("+") && cards.length) cards[cards.length - 1].text += " " + cl.slice(1).trim();
      else { cards.push({line: idx + 1, text: cl, ...(opts.keepComments ? {comments: commentBuf} : {})}); commentBuf = []; }
    }
    return {title, rawLines, cards, hspiceComments};
  }

  function uniqueSymbolPins(symbolPins) {
    const out = [], seen = new Set();
    for (const p of symbolPins || []) {
      const num = String(p?.number ?? "").trim();
      if (!num || seen.has(num)) continue;
      seen.add(num);
      out.push({...p, number: num, name: String(p?.name ?? "").trim(), fn: String(p?.fn ?? "").trim(), x: Number(p?.x) || 0, y: Number(p?.y) || 0, noConnect: !!p?.noConnect});
    }
    return out;
  }

  function sha256Hex(str) {
    if (globalThis.WaffleSHA256?.text) return globalThis.WaffleSHA256.text(str);
    try { if (typeof require === "function") return require("node:crypto").createHash("sha256").update(String(str ?? "")).digest("hex"); } catch {}
    return "";
  }

  // Extract vendor pin-order comments immediately preceding a .subckt card (key=desc, TI/PSpice ladder, inline pin order).
  function extractCommentHints(commentLines, ports) {
    const hints = {};
    if (!commentLines.length || !ports.length) return hints;
    const pipeLabels = [], portUp = new Set(ports.map(p => p.toUpperCase()));
    for (const raw of commentLines) {
      const line = raw.replace(/^\*+\s*/, "").trim();
      if (!line) continue;
      for (const m of line.matchAll(/\b([A-Za-z0-9_]+)\s*[:=]\s*([^,;|]+)/g)) {
        const key = m[1].trim(), desc = m[2].trim();
        if (portUp.has(key.toUpperCase()) && desc.length <= 64 && !/^connections?$/i.test(key)) hints[key] = desc;
      }
      const connM = /^connections?\s*:\s*(.+)$/i.exec(line);
      if (connM) { pipeLabels.push(connM[1].trim()); continue; }
      if (pipeLabels.length) {
        const barM = /^(?:\|\s*)+(.+)$/.exec(line);
        const text = barM?.[1].replace(/^\|\s*/, "").trim();
        if (text && !/^\.subckt\b/i.test(text) && !/^[-=_]+$/.test(text)) pipeLabels.push(text);
      }
      const ordM = /^(?:pin\s*order|pins?|nodes?)\s*:\s*(.+)$/i.exec(line);
      if (ordM) {
        const parts = ordM[1].split(/[\s,|/]+/).filter(Boolean);
        if (parts.length === ports.length) ports.forEach((p, idx) => { if (!hints[p]) hints[p] = parts[idx]; });
      }
    }
    if (pipeLabels.length === ports.length) ports.forEach((p, idx) => { if (!hints[p]) hints[p] = pipeLabels[idx]; });
    return hints;
  }

  const COMMENT_ROLE_PATTERNS = [
    [/non[- ]?inv(?:erting)?(?:\s+in(?:put)?)?|\+in\b|inp\b/i, "IN+"],
    [/\binv(?:erting)?(?:\s+in(?:put)?)?|-in\b|inn\b/i, "IN-"],
    [/pos(?:itive)?\s*(?:power|supply|rail)|vcc|vdd|\bv\+/i, "V+"],
    [/neg(?:ative)?\s*(?:power|supply|rail)|vee|vss|\bv-|ground|\bgnd\b/i, "V-"],
    [/\b(?:v?out(?:put)?)\b/i, "OUT"], [/\bdrain\b/i, "D"], [/\bgate\b/i, "G"], [/\bsource\b/i, "S"],
    [/\b(?:bulk|substrate)\b/i, "B"], [/\bcollector\b/i, "C"], [/\bbase\b/i, "B"], [/\bemitter\b/i, "E"],
    [/\banode\b/i, "A"], [/\bcathode\b/i, "K"], [/\b(?:enable|shutdown|shdn)\b/i, "EN"], [/\b(?:feedback|fb)\b/i, "FB"]
  ];
  const roleFromComment = text => COMMENT_ROLE_PATTERNS.find(([re]) => re.test(String(text || "").trim()))?.[1] || null;

  const SYNONYM_GROUPS = [
    ["IN+", "+IN", "INP", "NONINV", "VIN+", "VP_IN", "PLUS", "VIP"],
    ["IN-", "-IN", "INN", "INV", "VIN-", "VN_IN", "MINUS"],
    ["OUT", "VOUT", "OUTPUT", "VO", "O", "OUTA"],
    ["VCC", "VDD", "V+", "VP", "VS+", "VPOS", "PWR", "VDDP", "AVDD", "DVDD", "VIN"],
    ["VEE", "VSS", "V-", "VN", "VS-", "VNEG", "GND", "AGND", "DGND", "0"],
    ["D", "DRAIN"], ["G", "GATE"], ["S", "SOURCE"], ["B", "BULK", "SUB", "SUBSTRATE"],
    ["C", "COLLECTOR"], ["BASE"], ["E", "EMITTER"], ["A", "ANODE", "POS"], ["K", "CATHODE", "NEG"],
    ["EN", "ENABLE", "SHDN", "SHUTDOWN", "CE"], ["FB", "FEEDBACK", "ADJ", "SENSE"]
  ];
  const normTok = s => String(s ?? "").trim().toUpperCase().replace(/[−–]/g, "-").replace(/^[~!/]|[~!#]$/g, "").replace(/\s+/g, "");
  const synGroup = tok => SYNONYM_GROUPS.findIndex(g => g.includes(normTok(tok)));

  // Five-step pin auto-mapper: exact name -> synonym -> vendor comment hint -> pin number -> positional.
  function suggestPinMap(symbolPins, ports, commentHints = {}) {
    const uniquePins = uniqueSymbolPins(symbolPins), list = (ports || []).map(x => String(x ?? "").trim()).filter(Boolean);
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
    const remPins = uniquePins.filter(p => !usedPins.has(p.number) && !p.noConnect), remPorts = list.filter(port => !usedPorts.has(port));
    if (remPins.length === remPorts.length) remPins.forEach((p, i) => bind(p, remPorts[i], "positional"));
    return {pinMap: map, reasons};
  }

  const failRes = (error, extra = {}) => ({ok: false, error, subckts: [], models: [], rewrites: [], warnings: [], stripped: [], unsupported: [], ...extra});
  function stripBraces(s) {
    s = s.trim();
    if (s.length < 2 || s[0] !== "{" || s[s.length - 1] !== "}") return s;
    let d = 0;
    for (let i = 0; i < s.length - 1; i++) { d += (s[i] === "{") - (s[i] === "}"); if (d <= 0) return s; }
    return s.slice(1, -1).trim();
  }

  // Tokenise SPICE card tails keeping {...}, '...' (and optionally (...)) intact and joining key = value.
  function splitTokens(s, opts = {}) {
    const out = [], sep = opts.stripParens ? /[\s,()]/ : /[\s,]/;
    let i = 0;
    const read = () => {
      while (i < s.length && sep.test(s[i])) i++;
      let tok = "";
      while (i < s.length && !sep.test(s[i])) {
        if (s[i] === "{" || (opts.keepParens && s[i] === "(")) {
          const open = s[i], close = open === "{" ? "}" : ")";
          let d = 0; do { d += (s[i] === open) - (s[i] === close); tok += s[i++]; } while (i < s.length && d > 0);
        } else if (s[i] === "'") { const e = s.indexOf("'", i + 1), stop = e < 0 ? s.length : e + 1; tok += s.slice(i, stop); i = stop; }
        else tok += s[i++];
      }
      return tok;
    };
    for (let tok; (tok = read()); ) {
      if (tok === "=" && out.length) out[out.length - 1] += "=" + read();
      else if (tok.endsWith("=") && i < s.length) out.push(tok + read());
      else out.push(tok);
    }
    return out;
  }

  // Parse, sanitise and dialect-normalise a vendor SPICE model file.
  function importText(rawText, options = {}) {
    const raw = String(rawText ?? "");
    if (!raw.trim()) return failRes("SPICE model text is empty.");
    if (raw.length > LIMITS.bytes) return failRes("SPICE model file exceeds the 4 MB limit.");
    const enc = detectEncrypted(raw);
    if (enc) return failRes("This model is encrypted for " + enc.vendor + " and can only run there. Use a generic model instead.", {encrypted: true, vendor: enc.vendor, marker: enc.marker, suggestGeneric: true});

    let joined;
    try { joined = joinCards(raw, {keepComments: true, hspiceDollar: true, stripSemi: true, checkCtrl: true}); }
    catch (e) { return failRes(e.message); }
    const {rawLines, cards, hspiceComments} = joined;
    if (rawLines.length > LIMITS.lines) return failRes("SPICE model exceeds " + LIMITS.lines + " lines.");

    const rewrites = [], warnings = [], stripped = [], unsupported = [], outLines = [], subckts = [], models = [];
    const dialectScore = {pspice: 0, ltspice: 0, hspice: hspiceComments};
    let needsFullEngine = false, inControl = false, currentSub = null, subCards = 0, extraIdx = 0;

    for (const c of cards) {
      let t = c.text;
      const first = t.split(/\s+/)[0], cmd = first.toLowerCase();
      if (cmd === ".control") { inControl = true; stripped.push({line: c.line, card: ".control"}); continue; }
      if (cmd === ".endc") { inControl = false; continue; }
      if (inControl) continue;
      if (/^\.(?:un)?prot(?:ect)?$/.test(cmd)) { dialectScore.hspice++; rewrites.push({line: c.line, from: cmd, to: "(stripped)", note: "HSPICE protection marker removed"}); continue; }
      if (cmd === ".machine" || cmd === ".endmachine") { dialectScore.ltspice++; unsupported.push({line: c.line, construct: cmd, note: "LTspice state machines are unsupported; use a generic model"}); continue; }
      if (FORBIDDEN_CARD.test(t)) { stripped.push({line: c.line, card: first}); warnings.push("Line " + c.line + ": " + first + " was stripped for sandbox safety."); continue; }

      if (cmd === ".subckt") {
        if (subckts.length >= LIMITS.subckts) { warnings.push("Subcircuit count limit reached."); continue; }
        const m = /^\.subckt\s+(\S+)(.*)$/i.exec(t);
        if (m) {
          const ports = [], params = {};
          let inParams = false;
          for (const tok of splitTokens(m[2].trim())) {
            if (/^params:?$/i.test(tok)) { dialectScore.pspice++; inParams = true; continue; }
            if (inParams || tok.includes("=")) { const eq = /^(\w+)\s*=\s*(.+)$/.exec(tok); if (eq) params[eq[1]] = eq[2]; }
            else ports.push(tok);
          }
          currentSub = {name: m[1], ports, params, commentHints: extractCommentHints(c.comments, ports), line: c.line};
          subckts.push(currentSub); subCards = 0;
        }
        outLines.push(t); continue;
      }
      if (cmd === ".ends") { currentSub = null; outLines.push(t); continue; }
      if (currentSub && ++subCards > LIMITS.cards) return failRes("Subcircuit " + currentSub.name + " exceeds " + LIMITS.cards + " cards.", {subckts, models, rewrites, warnings, stripped, unsupported});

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
          } else {
            if (mType === "VDMOS") { dialectScore.ltspice++; needsFullEngine = true; warnings.push("Line " + c.line + ": LTspice VDMOS model " + mName + " uses the Full engine (or fallback NMOS)."); }
            models.push({name: mName, type: mType});
          }
        }
        outLines.push(t); continue;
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
      if (/^[EG]\S*\s+.*\b(LAPLACE|FREQ)\b/i.test(t)) {
        dialectScore.pspice++; needsFullEngine = true;
        warnings.push("Line " + c.line + ": " + first + " uses LAPLACE/FREQ (requires ngspice engine).");
      }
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
        const [, eName, n1, n2, val, rest] = ltPar, cparM = /\bcpar\s*=\s*(\S+)/i.exec(rest);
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

    const top = Object.entries(dialectScore).sort((a, b) => b[1] - a[1])[0];
    return {
      ok: true, encrypted: false, dialect: top[1] > 0 ? top[0] : "spice",
      engine: needsFullEngine ? "ngspice-wasm" : "builtin",
      sha256: options.hash === false ? "" : sha256Hex(raw), file: options.file || "",
      subckts, models, firstSubckt: subckts[0] || null, firstModel: models[0] || null,
      rewrites, warnings, stripped, unsupported,
      text: outLines.join("\n") + (outLines.length ? "\n" : "")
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

  const api = {importText, detectEncrypted, extractCommentHints, suggestPinMap, uniqueSymbolPins, parseKicadSimPins, sha256Hex, joinCards, splitTokens, FORBIDDEN_CARD, CTRL_RE, LIMITS};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSpiceVendor = api;
})();
