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

  // Deterministic lightweight SHA-256 fallback (pure JS) when WaffleSHA256 isn't loaded.
  function sha256Hex(str) {
    if (globalThis.WaffleSHA256?.text) return globalThis.WaffleSHA256.text(str);
    const bytes = new TextEncoder().encode(String(str ?? ""));
    const K = [
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
    ];
    const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const bitLen = bytes.length * 8;
    const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(padLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(padLen - 4, bitLen >>> 0, false);
    const W = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < padLen; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
        const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map(x => x.toString(16).padStart(8, "0")).join("");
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
    ["IN-", "-IN", "INN", "INV", "VIN-", "VN_IN", "MINUS", "VIN"],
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

    // 1. Exact normalized name match
    for (const port of list) {
      const np = normTok(port);
      const hit = uniquePins.find(p => !usedPins.has(p.number) && pinToks(p).some(t => normTok(t) === np));
      if (hit) bind(hit, port, "name");
    }
    // 2. Synonym match
    for (const port of list) {
      if (usedPorts.has(port)) continue;
      const sg = synGroup(port);
      if (sg < 0) continue;
      const hit = uniquePins.find(p => !usedPins.has(p.number) && pinToks(p).some(t => synGroup(t) === sg));
      if (hit) bind(hit, port, "synonym");
    }
    // 3. Vendor comment hint match
    for (const port of list) {
      if (usedPorts.has(port)) continue;
      const hint = commentHints[port];
      if (!hint) continue;
      const role = roleFromComment(hint) || hint;
      const rg = synGroup(role), nr = normTok(role);
      const hit = uniquePins.find(p => !usedPins.has(p.number) && pinToks(p).some(t => normTok(t) === nr || (rg >= 0 && synGroup(t) === rg)));
      if (hit) bind(hit, port, "comment");
    }
    // 4. Pin number match
    for (const port of list) {
      if (usedPorts.has(port)) continue;
      const np = normTok(port);
      const hit = uniquePins.find(p => !usedPins.has(p.number) && normTok(p.number) === np);
      if (hit) bind(hit, port, "number");
    }
    // 5. Positional fallback when remaining counts match
    const remPins = uniquePins.filter(p => !usedPins.has(p.number) && !p.noConnect);
    const remPorts = list.filter(port => !usedPorts.has(port));
    if (remPins.length === remPorts.length) {
      remPins.forEach((p, i) => bind(p, remPorts[i], "positional"));
    }
    return {pinMap: map, reasons};
  }

  // Parse, sanitise and dialect-normalise a vendor SPICE model file.
  function importText(rawText, options = {}) {
    const raw = String(rawText ?? "");
    if (!raw.trim()) return {ok: false, error: "SPICE model text is empty.", subckts: [], models: [], rewrites: [], warnings: [], stripped: []};
    if (raw.length > LIMITS.bytes) return {ok: false, error: "SPICE model file exceeds the 4 MB limit.", subckts: [], models: [], rewrites: [], warnings: [], stripped: []};
    const enc = detectEncrypted(raw);
    if (enc) {
      return {
        ok: false, encrypted: true, vendor: enc.vendor, marker: enc.marker,
        error: "This model is encrypted for " + enc.vendor + " and can only run there. Use a generic model instead.",
        suggestGeneric: true, subckts: [], models: [], rewrites: [], warnings: [], stripped: []
      };
    }

    const rawLines = raw.replace(/\r\n?/g, "\n").split("\n");
    if (rawLines.length > LIMITS.lines) return {ok: false, error: "SPICE model exceeds " + LIMITS.lines + " lines.", subckts: [], models: [], rewrites: [], warnings: [], stripped: []};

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
          const name = m[1], rest = m[2].trim().split(/\s+/).filter(Boolean);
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
        return {ok: false, error: "Subcircuit " + currentSub.name + " exceeds " + LIMITS.cards + " cards.", subckts, models, rewrites, warnings, stripped};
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

      // PSpice E/G VALUE={...} -> B-source V=... / I=...
      const valM = /^([EG]\S*)\s+(\S+)\s+(\S+)\s+VALUE\s*=\s*(.+)$/i.exec(t);
      if (valM) {
        dialectScore.pspice++;
        const isE = valM[1][0].toUpperCase() === "E";
        let expr = valM[4].trim();
        if (/^\{[^]*\}$/.test(expr)) expr = expr.slice(1, -1).trim();
        const bName = "B" + valM[1];
        const rewritten = bName + " " + valM[2] + " " + valM[3] + " " + (isE ? "V=" : "I=") + "{" + expr + "}";
        rewrites.push({line: c.line, from: valM[1] + " VALUE=...", to: bName, note: "PSpice VALUE={} rewritten to B-source"});
        outLines.push(rewritten);
        continue;
      }

      // PSpice E/G TABLE {expr} = (x1,y1) (x2,y2) ... -> B-source table(...)
      const tabM = /^([EG]\S*)\s+(\S+)\s+(\S+)\s+TABLE\s+(\{[^}]+\}|\S+)\s*=?\s*(.+)$/i.exec(t);
      if (tabM) {
        dialectScore.pspice++;
        const isE = tabM[1][0].toUpperCase() === "E";
        let xExpr = tabM[4].trim();
        if (/^\{[^]*\}$/.test(xExpr)) xExpr = xExpr.slice(1, -1).trim();
        const nums = tabM[5].replace(/[(),]/g, " ").trim().split(/\s+/).filter(Boolean);
        if (nums.length >= 2 && nums.length % 2 === 0) {
          const bName = "B" + tabM[1];
          const rewritten = bName + " " + tabM[2] + " " + tabM[3] + " " + (isE ? "V=" : "I=") + "{table(" + xExpr + "," + nums.join(",") + ")}";
          rewrites.push({line: c.line, from: tabM[1] + " TABLE", to: bName, note: "PSpice TABLE rewritten to B-source table()"});
          outLines.push(rewritten);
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
      if (/^A\S*\s+/i.test(t) && !cmd.startsWith(".")) {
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
        const rserM = /\brser\s*=\s*(\S+)/i.exec(rest);
        const lserM = /\blser\s*=\s*(\S+)/i.exec(rest);
        const cparM = /\bcpar\s*=\s*(\S+)/i.exec(rest);
        const restClean = rest.replace(/\b(?:rser|lser|cpar)\s*=\s*\S+/gi, "").trim();
        let inner = n1;
        if (rserM) {
          const next = eName + "#rs" + (++extraIdx);
          outLines.push("R" + eName + "_ser " + inner + " " + next + " " + rserM[1]);
          rewrites.push({line: c.line, from: eName + " Rser=" + rserM[1], to: "R" + eName + "_ser", note: "LTspice Rser expanded to explicit resistor"});
          inner = next;
        }
        if (lserM) {
          const next = eName + "#ls" + (++extraIdx);
          outLines.push("L" + eName + "_ser " + inner + " " + next + " " + lserM[1]);
          rewrites.push({line: c.line, from: eName + " Lser=" + lserM[1], to: "L" + eName + "_ser", note: "LTspice Lser expanded to explicit inductor"});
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

    const dialect = dialectScore.pspice >= dialectScore.ltspice && dialectScore.pspice >= dialectScore.hspice && dialectScore.pspice > 0 ? "pspice"
      : dialectScore.ltspice >= dialectScore.hspice && dialectScore.ltspice > 0 ? "ltspice"
      : dialectScore.hspice > 0 ? "hspice" : "spice";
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
