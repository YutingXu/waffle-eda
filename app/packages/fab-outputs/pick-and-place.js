"use strict";
// Pick-and-place placement solver: true pad centroids (IPC-7351 pad-extent
// bounding box, pad-center mean, area-weighted centroid, or footprint origin)
// and per-assembler rotation offsets with bottom-layer conventions and
// provenance tracking.
//
// Pure geometry/data paths are DOM-free so this module runs in Node, JSC,
// the import worker, and the browser. The interactive overrides/preview dialog loads WaffleUIKit lazily on demand.
globalThis.WafflePickAndPlace = (() => {
  const EPS = 1e-9;
  const RAD = Math.PI / 180;
  const MAX_RULES = 256;
  const MAX_PATTERN_LEN = 120;

  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const finite = v => typeof v === "number" && Number.isFinite(v);
  const str = v => typeof v === "string";

  const CENTROID_MODES = Object.freeze([
    Object.freeze(["pad-bbox", "Pad extents (IPC-7351)"]),
    Object.freeze(["pad-mean", "Pad centre mean"]),
    Object.freeze(["pad-area", "Pad area weighted"]),
    Object.freeze(["origin", "Footprint origin"])
  ]);
  const CENTROID_MODE_IDS = new Set(CENTROID_MODES.map(m => m[0]));

  const PAD_FILTERS = Object.freeze([
    Object.freeze(["electrical", "Electrical pads (SMD + plated THT)"]),
    Object.freeze(["smd", "Prefer SMD pads"]),
    Object.freeze(["all", "All pads (including mechanical)"])
  ]);
  const PAD_FILTER_IDS = new Set(PAD_FILTERS.map(m => m[0]));

  const BOTTOM_CONVENTIONS = Object.freeze([
    Object.freeze(["top-view", "Top-view CCW"]),
    Object.freeze(["bottom-view-mirror", "Bottom-view CCW (180° − top-view)"]),
    Object.freeze(["top-view-add180", "Top-view + 180°"])
  ]);
  const BOTTOM_CONVENTION_IDS = new Set(BOTTOM_CONVENTIONS.map(m => m[0]));
  // The stored name of a convention, or undefined. Settings up to 0.8.9 had two names for the view from below, which
  // gave two answers half a turn apart depending on how the part came to the bottom.
  const bottomConventionOf = v => v === "bottom-view-x" ? "bottom-view-mirror" : BOTTOM_CONVENTION_IDS.has(v) ? v : undefined;

  const ANGLE_RANGES = Object.freeze(["[0,360)", "(-180,180]"]);
  const MATCH_KINDS = Object.freeze(["ref", "mpn", "value", "footprint"]);
  const MATCH_PRIORITY = Object.freeze({ref: 0, mpn: 1, value: 2, footprint: 3});

  // ---------------------------------------------------------------------------
  // Built-in assembler rotation profiles.
  //
  // Offsets are specified in degrees counter-clockwise relative to standard
  // IPC-7351B / KiCad / Waffle zero-orientation footprints (pin 1 upper-left
  // for ICs, cathode left for diodes/LEDs, pins 1-2-3 left / 4-5 right for
  // SOT-23). Every rule carries a short provenance note so placement reports
  // explain why a component was rotated.
  const R = (pattern, offset, note, extra) => Object.freeze({
    match: "footprint", pattern, offset, mode: "replace", note, ...(extra || {})
  });

  const JLCPCB_RULES = Object.freeze([
    R("/^SOT[-_]?23(?:[-_]\\d+)?\\b/i", 180, "JLCPCB SOT-23 reel orientation (+180°)"),
    R("/^SOT[-_]?223\\b/i", 180, "JLCPCB SOT-223 tab orientation (+180°)"),
    R("/^SOT[-_]?89\\b/i", 180, "JLCPCB SOT-89 orientation (+180°)"),
    R("/^(?:SOT[-_]?323|SC[-_]?70)\\b/i", 180, "JLCPCB SOT-323 / SC-70 orientation (+180°)"),
    R("/^(?:SOIC|SOP|SSOP|TSSOP|MSOP|TSOP|VSOP|HSOP|HTSSOP)(?:[-_]|\\d)/i", 270, "JLCPCB gull-wing IC pin 1 bottom-left (+270°)"),
    R("/^(?:L?QFP|T?QFP|PQFP|MQFP|V?QFP|HQFP)(?:[-_]|\\d)/i", 270, "JLCPCB QFP pin 1 bottom-left (+270°)"),
    R("/^(?:[A-Z]?QFN|[A-Z]?DFN|MLF|[A-Z]?SON)(?:[-_]|\\d)/i", 270, "JLCPCB QFN / DFN pin 1 bottom-left (+270°)"),
    R("/^(?:[A-Z]?BGA|WLCSP|CSP)(?:[-_]|\\d)/i", 270, "JLCPCB BGA A1 bottom-left (+270°)"),
    R("/^(?:D[-_]|SOD(?:[-_]|\\d)|DO[-_]?214|SM[ABC](?:$|[-_](?:DO[-_]?214|Diode|Standard|Handsoldering)))/i", 180, "JLCPCB diode cathode right (+180°)"),
    R("/^LED(?:[-_]|\\d)/i", 180, "JLCPCB LED cathode right (+180°)"),
    R("/^(?:CP[-_]Tantalum|Tant|EIA[-_]?[ABCD]\\b)/i", 180, "JLCPCB tantalum capacitor anode orientation (+180°)"),
    R("/^USB[-_]?C\\b/i", 0, "JLCPCB USB-C receptacle baseline (0°)")
  ]);

  function defaultBottomOffsetSign(bottomConvention) {
    return bottomConvention === "bottom-view-mirror" ? 1 : -1;
  }

  const ASSEMBLERS = Object.freeze({
    none: Object.freeze({
      id: "none", name: "None (footprint orientation)", vendor: "",
      direction: "ccw", angleRange: "[0,360)", bottomConvention: "top-view", bottomOffsetSign: -1,
      style: "altium", units: "mm",
      description: "Exports raw footprint orientation (top-view CCW) with no automatic assembler offsets.",
      rules: Object.freeze([])
    }),
    jlcpcb: Object.freeze({
      id: "jlcpcb", name: "JLCPCB SMT", vendor: "JLCPCB",
      direction: "ccw", angleRange: "[0,360)", bottomConvention: "bottom-view-mirror", bottomOffsetSign: 1,
      style: "jlc", units: "mm",
      description: "JLCPCB / LCSC tape-and-reel rotation offsets (CCW top view, bottom parts 180° − top CCW, mm). Confirm polarized parts in JLCPCB's placement preview.",
      rules: JLCPCB_RULES
    }),
    pcbway: Object.freeze({
      id: "pcbway", name: "PCBWay SMT", vendor: "PCBWay",
      direction: "ccw", angleRange: "[0,360)", bottomConvention: "top-view", bottomOffsetSign: -1,
      style: "altium", units: "mm",
      description: "Top-view CCW on both sides, as Altium writes it, with per-package override support. Which rotation PCBWay expects for bottom parts is not confirmed.",
      rules: Object.freeze([])
    }),
    macrofab: Object.freeze({
      id: "macrofab", name: "MacroFab (IPC-7351B)", vendor: "MacroFab",
      direction: "ccw", angleRange: "[0,360)", bottomConvention: "bottom-view-mirror", bottomOffsetSign: 1,
      style: "macrofab", units: "mm",
      description: "MacroFab XYRS / IPC-7351B convention: CCW, with bottom-side rotation as viewed from the bottom.",
      rules: Object.freeze([])
    }),
    eurocircuits: Object.freeze({
      id: "eurocircuits", name: "Eurocircuits (IPC-7351B)", vendor: "Eurocircuits",
      direction: "ccw", angleRange: "[0,360)", bottomConvention: "bottom-view-mirror", bottomOffsetSign: 1,
      style: "eurocircuits", units: "mm",
      description: "Eurocircuits eC-assembly convention: IPC-7351B zero orientation with bottom-side rotation viewed from bottom.",
      rules: Object.freeze([])
    }),
    "ipc-7351": Object.freeze({
      id: "ipc-7351", name: "Generic IPC-7351B", vendor: "Generic",
      direction: "ccw", angleRange: "[0,360)", bottomConvention: "bottom-view-mirror", bottomOffsetSign: 1,
      style: "altium", units: "mm",
      description: "IPC-7351B standard: pad-extent centroid, CCW top view, bottom parts CCW as viewed from the bottom (180° − top CCW).",
      rules: Object.freeze([])
    }),
    custom: Object.freeze({
      id: "custom", name: "Custom", vendor: "User",
      direction: "ccw", angleRange: "[0,360)", bottomConvention: "top-view", bottomOffsetSign: -1,
      style: "altium", units: "mm",
      description: "Custom assembler rotation convention and user-defined package / component offset rules.",
      rules: Object.freeze([])
    })
  });

  const ASSEMBLER_OPTIONS = Object.freeze(Object.values(ASSEMBLERS).map(a => Object.freeze([a.id, a.name])));

  function assembler(id) {
    if (plain(id)) {
      const base = ASSEMBLERS[id.id] || ASSEMBLERS.custom;
      const bottomConvention = bottomConventionOf(id.bottomConvention) ?? base.bottomConvention;
      const bottomOffsetSign = id.bottomOffsetSign === -1 ? -1
        : (id.bottomOffsetSign === 1 ? 1
          : (bottomConventionOf(id.bottomConvention) ? defaultBottomOffsetSign(bottomConvention) : base.bottomOffsetSign));
      return {
        ...base,
        ...id,
        direction: id.direction === "cw" ? "cw" : base.direction,
        angleRange: ANGLE_RANGES.includes(id.angleRange) ? id.angleRange : base.angleRange,
        bottomConvention,
        bottomOffsetSign,
        rules: Array.isArray(id.rules) ? id.rules.map(cleanRule).filter(Boolean) : base.rules
      };
    }
    const key = str(id) ? id.trim().toLowerCase() : "";
    if (!key) return ASSEMBLERS.none;
    if (ASSEMBLERS[key]) return ASSEMBLERS[key];
    return ASSEMBLERS[assemblerForVendor(key)] || ASSEMBLERS.none;
  }

  function assemblerForVendor(vendorOrProfile) {
    const raw = plain(vendorOrProfile) ? (vendorOrProfile.vendor || vendorOrProfile.id || "") : String(vendorOrProfile || "");
    const k = raw.trim().toLowerCase();
    if (!k) return "none";
    if (k === "jlc" || k.includes("jlcpcb")) return "jlcpcb";
    if (k.includes("pcbway")) return "pcbway";
    if (k.includes("macrofab")) return "macrofab";
    if (k.includes("eurocircuits") || k === "ec") return "eurocircuits";
    if (k.includes("ipc")) return "ipc-7351";
    if (k === "custom") return "custom";
    return "none";
  }

  // ---------------------------------------------------------------------------
  // Formatting & angle normalization
  function normalizeAngle(deg, range = "[0,360)") {
    const v = finite(deg) ? deg : 0;
    let r = ((v % 360) + 360) % 360;
    if (Math.abs(r) < EPS || Math.abs(r - 360) < EPS) r = 0;
    if (range === "(-180,180]") {
      if (r > 180 + EPS) r -= 360;
      if (Math.abs(r + 180) < EPS) r = 180;
      if (Math.abs(r) < EPS) r = 0;
    }
    return r === 0 ? 0 : Math.round(r * 1e6) / 1e6;
  }

  function fixed(v, d) {
    const s = (+v).toFixed(d);
    if (s.charCodeAt(0) !== 45 || s.charCodeAt(1) !== 48) return s;
    for (let i = 2; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c !== 48 && !(i === 2 && c === 46)) return s;
    }
    return s.slice(1);
  }

  function trim(v, d = 6) {
    let s = fixed(v, d);
    if (s.indexOf(".") >= 0) {
      let e = s.length;
      while (s.charCodeAt(e - 1) === 48) e--;
      if (s.charCodeAt(e - 1) === 46) e--;
      s = s.slice(0, e);
    }
    return s === "-0" ? "0" : s;
  }

  function csvCell(v) {
    if (globalThis.WaffleFabOutputs?.csvCell) return globalThis.WaffleFabOutputs.csvCell(v);
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(s)) s = "'" + s;
    return "\"" + s.replace(/"/g, "\"\"") + "\"";
  }

  // ---------------------------------------------------------------------------
  // Package normalization & safe pattern matching
  function normalizePackageName(name) {
    let s = String(name || "").trim();
    if (!s) return "";
    // Strip KiCad library prefixes such as "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm".
    const colon = s.lastIndexOf(":");
    if (colon >= 0 && colon < s.length - 1) s = s.slice(colon + 1).trim();
    return s;
  }

  // Linear-time two-pointer glob matcher (* and ?, case-insensitive).
  function matchGlob(pattern, text) {
    const p = pattern.toLowerCase(), s = text.toLowerCase();
    let pi = 0, si = 0, star = -1, mark = 0;
    while (si < s.length) {
      if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
        pi++; si++;
      } else if (pi < p.length && p[pi] === "*") {
        star = pi++;
        mark = si;
      } else if (star !== -1) {
        pi = star + 1;
        si = ++mark;
      } else {
        return false;
      }
    }
    while (pi < p.length && p[pi] === "*") pi++;
    return pi === p.length;
  }

  // Static ReDoS guard: rejects backreferences, lookarounds, excessive alternation,
  // large repetition bounds, stacked quantifiers, and quantified groups containing
  // inner quantifiers, variable-length quantifiers, or alternations.
  function isSafeRegex(body) {
    if (!body || body.length > MAX_PATTERN_LEN) return false;
    const stack = [{hasRep: false, hasAlt: false, hasVar: false}];
    let inClass = false, altCount = 0, lastWasQuant = false;
    const readRepetition = idx => {
      const ch = body[idx];
      if (ch === "+" || ch === "*") return {end: idx + 1, repeats: true, variable: true};
      if (ch === "?") return {end: idx + 1, repeats: false, variable: true};
      if (ch === "{") {
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(body.slice(idx));
        if (!m) return null;
        const lo = Number(m[1]), hi = m[2] === undefined ? lo : (m[2] === "" ? Infinity : Number(m[2]));
        if (lo > 100 || (Number.isFinite(hi) && hi > 100) || hi < lo) return {invalid: true};
        return {end: idx + m[0].length, repeats: hi > 1, variable: lo !== hi};
      }
      return null;
    };

    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch === "\\") {
        if (i + 1 >= body.length) return false;
        const next = body[i + 1];
        if (!inClass && ((next >= "1" && next <= "9") || next === "k")) return false;
        i++;
        lastWasQuant = false;
        continue;
      }
      if (inClass) {
        if (ch === "]") inClass = false;
        continue;
      }
      if (ch === "[") {
        inClass = true;
        lastWasQuant = false;
        continue;
      }
      if (ch === "(") {
        if (body[i + 1] === "?") {
          const t = body[i + 2];
          if (t === "=" || t === "!" || (t === "<" && (body[i + 3] === "=" || body[i + 3] === "!"))) return false;
          if (t === ":") i += 2;
          else if (t === "<") {
            const close = body.indexOf(">", i + 3);
            if (close === -1) return false;
            i = close;
          }
        }
        stack.push({hasRep: false, hasAlt: false, hasVar: false});
        lastWasQuant = false;
        continue;
      }
      if (ch === ")") {
        if (stack.length <= 1) return false;
        const grp = stack.pop();
        const rep = readRepetition(i + 1);
        if (rep?.invalid) return false;
        if (rep?.repeats) {
          if (grp.hasRep || grp.hasAlt || grp.hasVar) return false;
          i = rep.end - 1;
          if (body[i + 1] === "?") i++;
          lastWasQuant = true;
          stack[stack.length - 1].hasRep = true;
          if (rep.variable) stack[stack.length - 1].hasVar = true;
        } else {
          if (rep) {
            i = rep.end - 1;
            if (body[i + 1] === "?") i++;
            lastWasQuant = true;
            if (rep.variable) stack[stack.length - 1].hasVar = true;
          } else {
            lastWasQuant = false;
          }
          if (grp.hasRep) stack[stack.length - 1].hasRep = true;
          if (grp.hasAlt) stack[stack.length - 1].hasAlt = true;
          if (grp.hasVar) stack[stack.length - 1].hasVar = true;
        }
        continue;
      }
      if (ch === "|") {
        altCount++;
        if (altCount > 16) return false;
        stack[stack.length - 1].hasAlt = true;
        lastWasQuant = false;
        continue;
      }
      const rep = readRepetition(i);
      if (rep) {
        if (rep.invalid) return false;
        if (lastWasQuant) return false;
        if (rep.repeats) stack[stack.length - 1].hasRep = true;
        if (rep.variable) stack[stack.length - 1].hasVar = true;
        i = rep.end - 1;
        if (body[i + 1] === "?") i++;
        lastWasQuant = true;
        continue;
      }
      lastWasQuant = false;
    }
    return !inClass && stack.length === 1;
  }

  function compilePattern(pattern) {
    const raw = String(pattern || "").trim();
    if (!raw || raw.length > MAX_PATTERN_LEN) return null;
    if (raw.length >= 2 && raw.startsWith("/")) {
      const last = raw.lastIndexOf("/");
      if (last > 0) {
        const body = raw.slice(1, last), flags = raw.slice(last + 1);
        if (!/^i?$/.test(flags)) return null;
        if (!isSafeRegex(body)) return null;
        try { return {regex: new RegExp(body, flags.includes("i") ? "i" : "")}; } catch { return null; }
      }
    }
    if (raw.includes("*") || raw.includes("?")) {
      return {glob: raw};
    }
    return {exact: raw.toLowerCase()};
  }

  function matchSingle(compiled, target, kind) {
    const candidates = [target];
    if (kind === "footprint") {
      const stripped = normalizePackageName(target);
      if (stripped && stripped !== target) candidates.push(stripped);
      const dashed = stripped.replace(/[_\s]+/g, "-");
      if (dashed && !candidates.includes(dashed)) candidates.push(dashed);
    }

    if (compiled.regex) {
      return candidates.some(c => compiled.regex.test(c));
    }
    if (compiled.glob) {
      return candidates.some(c => matchGlob(compiled.glob, c));
    }
    if (kind === "ref" && compiled.exact.includes(",")) {
      const list = compiled.exact.split(",").map(s => s.trim()).filter(Boolean);
      const lower = target.toLowerCase();
      return list.includes(lower);
    }
    if (kind === "footprint") {
      const want = compiled.exact, wantDash = want.replace(/[_\s]+/g, "-");
      return candidates.some(c => {
        const lc = c.toLowerCase();
        return lc === want || lc === wantDash;
      });
    }
    return candidates.some(c => c.toLowerCase() === compiled.exact);
  }

  // Returns 0 (no match), 1 (direct match), or 2 (panel base-refdes fallback match).
  function matchCompiled(compiled, target, kind, baseRef) {
    const rawTarget = String(target || "").trim();
    if (!rawTarget || !compiled) return 0;
    if (matchSingle(compiled, rawTarget, kind)) return 1;
    if (kind === "ref" && baseRef && baseRef !== rawTarget && matchSingle(compiled, baseRef, kind)) return 2;
    return 0;
  }

  function matchPattern(pattern, target, kind = "footprint") {
    const compiled = compilePattern(pattern);
    if (!compiled) return false;
    // Only the public string matcher infers a panel suffix. Placements carry their source explicitly.
    const baseRef = kind === "ref" && !String(pattern).includes("_") ? String(target).trim().replace(/_\d+$/, "") : null;
    return matchCompiled(compiled, target, kind, baseRef) > 0;
  }

  // ---------------------------------------------------------------------------
  // Rotation rule cleaning, parsing, and formatting
  function parseOffsetNumber(v) {
    if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) <= 3600 ? v : NaN;
    if (typeof v !== "string") return NaN;
    const cleaned = v.replace(/°|deg/gi, "").trim();
    if (!cleaned) return NaN;
    const n = Number(cleaned);
    return Number.isFinite(n) && Math.abs(n) <= 3600 ? n : NaN;
  }

  function inferMatchKind(pattern) {
    const p = String(pattern || "").trim();
    if (!p) return "footprint";
    if (p.startsWith("/") || p.includes("*") || p.includes("?")) return "footprint";
    if (/^[A-Z]{1,4}\d+(?:_\d+)?(?:\s*,\s*[A-Z]{1,4}\d+(?:_\d+)?)*$/i.test(p)) return "ref";
    return "footprint";
  }

  // An unknown centroid mode throws for job input (no notes); settings loaded from a document, project or
  // profile pass a notes array, and the mode is dropped from the rule with a note naming it.
  function ruleCentroid(value, match, pattern, notes) {
    if (value === undefined || value === null) return undefined;
    const mode = str(value) ? value.trim().toLowerCase() : value;
    if (CENTROID_MODE_IDS.has(mode)) return mode;
    const modes = [...CENTROID_MODE_IDS].join(", ");
    if (!Array.isArray(notes)) throw new Error("Unknown centroid mode " + JSON.stringify(value) + " for " + pattern + ": use one of " + modes + ".");
    notes.push("Pick and place rule " + match + " " + pattern + ": centroid " + JSON.stringify(value) + " is not a centroid mode (" + modes + ") and is ignored.");
    return undefined;
  }

  function cleanRule(raw, notes) {
    if (!plain(raw)) return null;
    let match = str(raw.match) ? raw.match.trim().toLowerCase() : "";
    let pattern = str(raw.pattern) ? raw.pattern.trim() : "";
    if (!match || !pattern) {
      for (const [k, kind] of [["ref", "ref"], ["refdes", "ref"], ["designator", "ref"],
        ["mpn", "mpn"], ["part", "mpn"], ["value", "value"], ["comment", "value"],
        ["footprint", "footprint"], ["package", "footprint"]]) {
        if (str(raw[k]) && raw[k].trim()) { match = kind; pattern = raw[k].trim(); break; }
      }
    }
    if (!MATCH_KINDS.includes(match) || !pattern || pattern.length > MAX_PATTERN_LEN) return null;
    if (!compilePattern(pattern)) return null;
    const offset = parseOffsetNumber(raw.offset);
    const centroid = ruleCentroid(raw.centroid, match, pattern, notes);
    if (!Number.isFinite(offset) && !centroid) return null;
    const out = {match, pattern};
    if (Number.isFinite(offset)) {
      out.offset = Math.round(offset * 1e6) / 1e6;
      out.mode = raw.mode === "add" ? "add" : "replace";
      if (raw.bottomOffset != null && raw.bottomOffset !== "") {
        const bo = parseOffsetNumber(raw.bottomOffset);
        if (Number.isFinite(bo)) out.bottomOffset = Math.round(bo * 1e6) / 1e6;
      }
    }
    if (centroid) out.centroid = centroid;
    if (str(raw.note) && raw.note.trim()) out.note = raw.note.trim().slice(0, 160);
    else if (str(raw.reason) && raw.reason.trim()) out.note = raw.reason.trim().slice(0, 160);
    return out;
  }

  // `pattern:+90`, `pattern=+90`, `pattern+=-90`, and an optional field tag (`val:10k:+90`).
  const OFFSET_ENTRY = /^(.+?)\s*(\+=|[:=])\s*([+-]?\d+(?:\.\d+)?)\s*(?:°|deg)?$/i;
  const FIELD_TAGS = "ref|refdes|designator|fp|footprint|pkg|package|mpn|val|value";
  const FIELD_TAG = new RegExp("^(" + FIELD_TAGS + ")\\s*:\\s*(.+)$", "i");
  const TAG_LEAD = new RegExp("^(?:" + FIELD_TAGS + ")\\s*:\\s*", "i"), TAG_ONLY = new RegExp("^(?:" + FIELD_TAGS + ")\\s*:$", "i");
  // A trailing `:centroid=<mode>` on an entry that is not already a rotation entry sets the part's centroid
  // mode: `U803:centroid=origin`, `U803:+90:centroid=origin`. Before the suffix, a field tag and one value
  // (`fp:0603:centroid=origin`) is the pattern, not a rotation. A centroid-only pattern may be quoted
  // (`"CONN:5":centroid=origin`) when it would otherwise read as a rotation.
  const CENTROID_SUFFIX = /\s*:\s*centroid\s*=([^:]*)$/i;
  const QUOTED = /^".*"$/;

  function parseOverrideEntry(entry, notes) {
    const s = String(entry || "").trim();
    if (!s) return null;
    const c = OFFSET_ENTRY.test(s) ? null : CENTROID_SUFFIX.exec(s);
    const body = c ? s.slice(0, c.index) : s;
    const tag = c && FIELD_TAG.exec(body);
    const m = tag && !OFFSET_ENTRY.test(tag[2]) ? null : OFFSET_ENTRY.exec(body);
    if (!m && !c) return null;
    let match = null, pattern = (m ? m[1] : body).trim();
    const tagged = FIELD_TAG.exec(pattern);
    if (tagged) {
      const tag = tagged[1].toLowerCase();
      pattern = tagged[2].trim();
      match = (tag === "ref" || tag === "refdes" || tag === "designator") ? "ref"
        : (tag === "mpn") ? "mpn"
        : (tag === "val" || tag === "value") ? "value"
        : "footprint";
    }
    if (!m && QUOTED.test(pattern)) pattern = pattern.slice(1, -1);
    if (!pattern) return null;
    return cleanRule({match: match || inferMatchKind(pattern), pattern, ...(c ? {centroid: c[1]} : {}),
      ...(m ? {offset: Number(m[3]), mode: m[2] === "+=" ? "add" : "replace"} : {})}, notes);
  }

  function parseOverrides(input, notes) {
    if (!input) return [];
    const out = [];
    if (Array.isArray(input)) {
      for (const item of input) {
        const r = str(item) ? parseOverrideEntry(item, notes) : cleanRule(item, notes);
        if (r) out.push(r);
        if (out.length >= MAX_RULES) break;
      }
      return out;
    }
    if (str(input)) {
      // Split by semicolons, newlines, or commas not inside /regex/ or comma-containing patterns.
      const isRegexStart = s => {
        const t = s.trim();
        return !t || TAG_ONLY.test(t);
      };
      const hasCompleteEntry = s => {
        const t = s.trim();
        if (!t) return false;
        const body = t.replace(TAG_LEAD, "");
        return /^.+\s*(?:\+=|[:=])\s*[+-]?\d+(?:\.\d+)?\s*(?:°|deg)?$/i.test(body) || CENTROID_SUFFIX.test(body);
      };
      let cur = "", inRegex = false, inClass = false;
      const parts = [];
      for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        let bs = 0;
        for (let j = i - 1; j >= 0 && input[j] === "\\"; j--) bs++;
        const escaped = (bs % 2) === 1;
        if (!escaped) {
          if (!inRegex && ch === "/" && isRegexStart(cur)) { inRegex = true; inClass = false; }
          else if (inRegex) {
            if (ch === "[" && !inClass) inClass = true;
            else if (ch === "]" && inClass) inClass = false;
            else if (ch === "/" && !inClass) inRegex = false;
          }
        }
        if (!inRegex && (ch === ";" || ch === "\n" || ch === "\r")) {
          if (cur.trim()) parts.push(cur.trim());
          cur = "";
        } else if (!inRegex && ch === "," && hasCompleteEntry(cur)) {
          if (cur.trim()) parts.push(cur.trim());
          cur = "";
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) parts.push(cur.trim());
      for (const part of parts) {
        const r = parseOverrideEntry(part, notes);
        if (r) out.push(r);
        if (out.length >= MAX_RULES) break;
      }
      return out;
    }
    if (plain(input)) {
      for (const [k, v] of Object.entries(input)) {
        if (k === "__proto__" || k === "constructor") continue;
        if (finite(v)) {
          const r = parseOverrideEntry(k + ":" + v, notes);
          if (r) out.push(r);
        } else if (plain(v)) {
          const r = cleanRule({pattern: k, match: inferMatchKind(k), ...v}, notes);
          if (r) out.push(r);
        }
        if (out.length >= MAX_RULES) break;
      }
      return out;
    }
    return out;
  }

  // Stored rules pass notes, as cleanSettings does: a bad centroid is dropped and noted, never thrown.
  function formatOverrides(rules, notes) {
    const list = parseOverrides(rules, notes);
    const sep = list.some(r => r.pattern.includes(",")) ? "; " : ", ";
    return list.map(r => {
      const prefix = r.match === "footprint" && inferMatchKind(r.pattern) === "footprint" && !TAG_LEAD.test(r.pattern + ":") ? ""
        : r.match === "ref" && inferMatchKind(r.pattern) === "ref" ? ""
        : (r.match === "footprint" ? "fp" : r.match === "value" ? "val" : r.match) + ":";
      if (r.offset !== undefined) return prefix + r.pattern + (r.mode === "add" ? "+=" : ":") + (r.offset > 0 ? "+" : "") + trim(r.offset, 4) + (r.centroid ? ":centroid=" + r.centroid : "");
      const quote = OFFSET_ENTRY.test(prefix + r.pattern) || QUOTED.test(r.pattern);
      return prefix + (quote ? "\"" + r.pattern + "\"" : r.pattern) + ":centroid=" + r.centroid;
    }).join(sep);
  }

  // Stored settings: a bad centroid mode in a rule is dropped and noted in notes, never thrown.
  function cleanSettings(raw, notes = []) {
    if (!plain(raw)) return null;
    const out = {};
    if (CENTROID_MODE_IDS.has(raw.centroidMode || raw.centroid)) out.centroidMode = raw.centroidMode || raw.centroid;
    if (PAD_FILTER_IDS.has(raw.padFilter)) out.padFilter = raw.padFilter;
    if (str(raw.assembler) && ASSEMBLERS[raw.assembler.trim().toLowerCase()]) out.assembler = raw.assembler.trim().toLowerCase();
    if (bottomConventionOf(raw.bottomConvention)) out.bottomConvention = bottomConventionOf(raw.bottomConvention);
    if (raw.direction === "cw" || raw.direction === "ccw") out.direction = raw.direction;
    if (ANGLE_RANGES.includes(raw.angleRange)) out.angleRange = raw.angleRange;
    if (raw.bottomOffsetSign === -1 || raw.bottomOffsetSign === 1) out.bottomOffsetSign = raw.bottomOffsetSign;
    if (typeof raw.provenance === "boolean") out.provenance = raw.provenance;
    const rules = parseOverrides(raw.overrides ?? raw.rules ?? raw.rotationOverrides, notes);
    if (rules.length) out.overrides = rules;
    return Object.keys(out).length ? out : null;
  }

  // ---------------------------------------------------------------------------
  // True pad centroid computation
  //
  // Computes each pad's analytical extents, center, and copper area in the
  // footprint's local coordinate frame (accounting for pad offset, pad shape,
  // and pad-local rotation), then transforms the resulting local centroid to
  // board coordinates with Waffle.world([cx, cy], item). Transforming the
  // intrinsic local centroid keeps the pick-up point rigidly attached to the
  // component body at arbitrary component rotations (e.g. 30°, 45°) and under
  // bottom-side mirroring (item.mirror or def.mirrorOf).
  function isCopperLayer(layer) {
    return layer === "Multi" || WaffleLayers.index(layer) >= 0;
  }

  function classifyPad(p, item, side) {
    if (!p || p.kind === "via" || p.thermalVia === true) return null;
    const PCB = globalThis.WafflePCBAppearance;
    const L = globalThis.WaffleResolvedLand;
    const layer = WaffleLayers.padLayer(item, p);
    const d = p.drill > 0 ? p.drill : 0;
    const eff = L?.effective ? L.effective(p, side) : null;
    const land = L?.geometry ? (L.geometry(p, side) || L.geometry(p, layer)) : null;
    const w = land?.w > 0 ? land.w : (p.w > 0 ? p.w : d);
    const h = land?.h > 0 ? land.h : (p.h > 0 ? p.h : d);
    if (!(w > 0 && h > 0) && !(d > 0)) return null;

    const copper = isCopperLayer(layer);
    const plated = d > 0 ? (PCB?.padPlated ? PCB.padPlated(p, item, layer) : p.plated !== false) : true;
    const holeOnly = p.holeOnly === true || eff?.holeOnly === true || land?.holeOnly === true
      || (d > 0 && !(p.w > 0 && p.h > 0));
    const hasPin = (p.number != null && String(p.number).trim() !== "") || !!(PCB?.padNet ? PCB.padNet(p, item) : (item?.pinNets?.[p.number] ?? p.net));
    const mechanical = p.mechanical === true || p.kind === "hole" || !copper || (d > 0 && !plated) || (holeOnly && !hasPin);

    let kind;
    if (mechanical) kind = "mechanical";
    else if (d > 0) kind = "tht";
    else kind = "smd";

    return {pad: p, land, w, h, d, layer, kind};
  }

  function rotatePoint(x, y, cos, sin) {
    return [x * cos - y * sin, x * sin + y * cos];
  }

  function polygonMetrics(poly, px, py, angleDeg) {
    const rad = (angleDeg || 0) * RAD, cos = Math.cos(rad), sin = Math.sin(rad);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let area2 = 0, cxAcc = 0, cyAcc = 0;
    const pts = [];
    for (const q of poly) {
      const [rx, ry] = rotatePoint(q[0], q[1], cos, sin);
      const x = px + rx, y = py + ry;
      pts.push([x, y]);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const cross = a[0] * b[1] - b[0] * a[1];
      area2 += cross;
      cxAcc += (a[0] + b[0]) * cross;
      cyAcc += (a[1] + b[1]) * cross;
    }
    const area = Math.abs(area2) / 2;
    const center = area > EPS ? [cxAcc / (3 * area2), cyAcc / (3 * area2)] : [(minX + maxX) / 2, (minY + maxY) / 2];
    return {bounds: [minX, minY, maxX, maxY], center, area: area > EPS ? area : (maxX - minX) * (maxY - minY)};
  }

  function padLocalMetrics(entry) {
    const {pad: p, land, w, h, d} = entry;
    const px = finite(land?.x) ? land.x : (finite(p.x) ? p.x : 0);
    const py = finite(land?.y) ? land.y : (finite(p.y) ? p.y : 0);
    const angle = finite(land?.angle) ? land.angle : (finite(p.angle) ? p.angle : 0);
    const shape = land?.shape || (p.shape === "round" ? (Math.abs(w - h) < EPS ? "circle" : "obround") : (p.shape || "rect"));

    if (shape === "custom" && Array.isArray(land?.poly || p.poly) && (land?.poly || p.poly).length >= 3) {
      return polygonMetrics(land?.poly || p.poly, px, py, angle);
    }

    const rad = angle * RAD;
    const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
    const hw = w / 2, hh = h / 2;

    if (shape === "circle" || (shape === "round" && Math.abs(w - h) < EPS)) {
      const r = Math.max(hw, hh, d / 2);
      return {bounds: [px - r, py - r, px + r, py + r], center: [px, py], area: Math.PI * r * r};
    }

    if (shape === "ellipse") {
      const hx = Math.hypot(hw * cos, hh * sin);
      const hy = Math.hypot(hw * sin, hh * cos);
      return {bounds: [px - hx, py - hy, px + hx, py + hy], center: [px, py], area: Math.PI * hw * hh};
    }

    if (shape === "obround" || shape === "oval" || shape === "oblong") {
      const r = Math.min(hw, hh);
      const halfSpan = Math.abs(hw - hh);
      const hx = (hw >= hh ? halfSpan * cos : halfSpan * sin) + r;
      const hy = (hw >= hh ? halfSpan * sin : halfSpan * cos) + r;
      const area = Math.PI * r * r + 2 * r * Math.abs(w - h);
      return {bounds: [px - hx, py - hy, px + hx, py + hy], center: [px, py], area};
    }

    if (shape === "roundrect") {
      const ratio = globalThis.Waffle.padCornerRatio(p);
      const r = finite(land?.r) ? land.r : Math.min(w, h) * ratio;
      const a = Math.max(0, hw - r), b = Math.max(0, hh - r);
      const hx = a * cos + b * sin + r;
      const hy = a * sin + b * cos + r;
      const area = w * h - (4 - Math.PI) * r * r;
      return {bounds: [px - hx, py - hy, px + hx, py + hy], center: [px, py], area: Math.max(area, EPS)};
    }

    if (shape === "octagon") {
      const t = finite(land?.t) ? land.t : 0.25 * Math.min(w, h);
      const poly = [[-hw + t, -hh], [hw - t, -hh], [hw, -hh + t], [hw, hh - t], [hw - t, hh], [-hw + t, hh], [-hw, hh - t], [-hw, -hh + t]];
      return polygonMetrics(poly, px, py, angle);
    }

    // Default rectangle
    const hx = hw * cos + hh * sin;
    const hy = hw * sin + hh * cos;
    return {bounds: [px - hx, py - hy, px + hx, py + hy], center: [px, py], area: Math.max(w * h, EPS)};
  }

  function toWorld(local, item) {
    const A = globalThis.Waffle;
    if (A?.world) return A.world(local, item);
    const mx = item?.mirror === true ? -local[0] : local[0], my = local[1];
    const rad = (item?.angle || 0) * RAD, cos = Math.cos(rad), sin = Math.sin(rad);
    return [(item?.x || 0) + mx * cos - my * sin, (item?.y || 0) + mx * sin + my * cos];
  }

  function selectPadsForCentroid(classified, padFilter) {
    const smd = classified.filter(e => e.kind === "smd");
    const tht = classified.filter(e => e.kind === "tht");
    const electrical = classified.filter(e => e.kind !== "mechanical");
    const mechanical = classified.filter(e => e.kind === "mechanical");

    if (padFilter === "all") {
      return classified.length ? {selected: classified, source: "pads-all"} : {selected: [], source: "fallback-origin"};
    }
    if (padFilter === "smd") {
      if (smd.length) return {selected: smd, source: "pads-smd"};
      if (tht.length) return {selected: tht, source: "pads-tht"};
      if (mechanical.length) return {selected: mechanical, source: "pads-mechanical"};
      return {selected: [], source: "fallback-origin"};
    }
    // Default "electrical": SMD + plated THT, ignoring mechanical-only mounting holes unless no electrical pads exist.
    if (electrical.length) {
      const source = smd.length && !tht.length ? "pads-smd" : (!smd.length && tht.length ? "pads-tht" : "pads-electrical");
      return {selected: electrical, source};
    }
    if (mechanical.length) return {selected: mechanical, source: "pads-mechanical"};
    return {selected: [], source: "fallback-origin"};
  }

  function padCentroid(item, fp, side, opts = {}) {
    const mode = CENTROID_MODE_IDS.has(opts.centroidMode || opts.mode) ? (opts.centroidMode || opts.mode) : "pad-bbox";
    const padFilter = PAD_FILTER_IDS.has(opts.padFilter) ? opts.padFilter : "electrical";
    const origin = [finite(item?.x) ? item.x : 0, finite(item?.y) ? item.y : 0];
    const resolvedSide = side || (item?.layer === "Bottom" ? "Bottom" : "Top");

    if (mode === "origin") {
      return {
        at: origin, origin, local: [0, 0], delta: [0, 0], deltaCam: [0, 0],
        mode: "origin", source: "origin", padCount: 0, ignoredPadCount: (fp?.pads || []).length
      };
    }

    const rawPads = Array.isArray(fp?.pads) ? fp.pads : [];
    const classified = [];
    for (const p of rawPads) {
      const entry = classifyPad(p, item, resolvedSide);
      if (entry) classified.push(entry);
    }
    const {selected, source} = selectPadsForCentroid(classified, padFilter);
    if (!selected.length) {
      return {
        at: origin, origin, local: [0, 0], delta: [0, 0], deltaCam: [0, 0],
        mode, source: "fallback-origin", padCount: 0, ignoredPadCount: rawPads.length
      };
    }

    const metrics = selected.map(padLocalMetrics);
    let local;
    if (mode === "pad-mean") {
      let sx = 0, sy = 0;
      for (const m of metrics) { sx += m.center[0]; sy += m.center[1]; }
      local = [sx / metrics.length, sy / metrics.length];
    } else if (mode === "pad-area") {
      let sx = 0, sy = 0, sa = 0;
      for (const m of metrics) {
        const w = m.area > EPS ? m.area : 1;
        sx += m.center[0] * w;
        sy += m.center[1] * w;
        sa += w;
      }
      local = sa > EPS ? [sx / sa, sy / sa] : [0, 0];
    } else {
      // "pad-bbox": geometric center of pad copper extents bounding box
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const m of metrics) {
        if (m.bounds[0] < minX) minX = m.bounds[0];
        if (m.bounds[1] < minY) minY = m.bounds[1];
        if (m.bounds[2] > maxX) maxX = m.bounds[2];
        if (m.bounds[3] > maxY) maxY = m.bounds[3];
      }
      local = [(minX + maxX) / 2, (minY + maxY) / 2];
    }

    if (Math.abs(local[0]) < 1e-12) local[0] = 0;
    if (Math.abs(local[1]) < 1e-12) local[1] = 0;

    const at = toWorld(local, item);
    const dx = at[0] - origin[0], dy = at[1] - origin[1];
    return {
      at,
      origin,
      local,
      delta: [Math.abs(dx) < 1e-12 ? 0 : dx, Math.abs(dy) < 1e-12 ? 0 : dy],
      deltaCam: [Math.abs(dx) < 1e-12 ? 0 : dx, Math.abs(dy) < 1e-12 ? 0 : -dy],
      mode,
      source,
      padCount: selected.length,
      ignoredPadCount: rawPads.length - selected.length
    };
  }

  // ---------------------------------------------------------------------------
  // Per-assembler rotation offset resolution
  function extractMpn(item, def) {
    const params = {...(def?.parameters || {}), ...(item?.parameters || {})};
    for (const key of ["MPN", "Mfg Part #", "Manufacturer Part Number", "Part Number", "LCSC #", "LCSC Part #", "JLC #", "Supplier PN"]) {
      const v = params[key];
      if (v != null && String(v).trim()) return String(v).trim();
    }
    for (const [k, v] of Object.entries(params)) {
      if (/^(?:mpn|mfg\s*part|lcsc|supplier\s*pn)/i.test(k) && v != null && String(v).trim()) return String(v).trim();
    }
    return "";
  }

  function componentParamOffset(item, def) {
    if (finite(item?.pnpRotationOffset)) {
      return {offset: item.pnpRotationOffset, source: "component", match: "ref", pattern: item.ref || "", mode: "replace", note: "Component pnpRotationOffset"};
    }
    const sources = [
      [item?.parameters, "component"],
      [def?.parameters, "definition"]
    ];
    for (const [params, source] of sources) {
      if (!plain(params)) continue;
      for (const [k, v] of Object.entries(params)) {
        if (/^(?:pnp|cpl)?\s*rotation\s*offset$/i.test(k.trim())) {
          const n = parseOffsetNumber(v);
          if (Number.isFinite(n)) {
            return {offset: n, source, match: "ref", pattern: item?.ref || "", mode: "replace", note: "Parameter " + k.trim()};
          }
        }
      }
    }
    return null;
  }

  const compiledCache = new WeakMap();
  function compileRules(rules) {
    if (!Array.isArray(rules) || !rules.length) return [];
    const cached = compiledCache.get(rules);
    if (cached) return cached;
    const out = [];
    for (const r of rules) {
      const c = r._compiled || compilePattern(r.pattern);
      if (!c) continue;
      out.push(r._compiled ? r : {...r, _compiled: c});
    }
    if (Object.isFrozen(rules)) compiledCache.set(rules, out);
    return out;
  }

  function buildTiers(opts, profile) {
    return [
      ["job-override", compileRules(parseOverrides(opts.rotationOverrides ?? opts.pnpRotationOverrides))],
      ["project-override", compileRules(parseOverrides(opts.projectOverrides))],
      ["profile-override", compileRules(parseOverrides(opts.profileOverrides))],
      ["assembler:" + profile.id, compileRules(profile.rules || [])]
    ];
  }

  function stripCompiled(rule) {
    const {_compiled, ...rest} = rule;
    void _compiled;
    return rest;
  }

  // field: "offset" for rotation, "centroid" for the centroid mode; rules without it take no part.
  function matchRuleTier(rules, targets, tierName, assemblerId, field) {
    if (!rules || !rules.length) return null;
    // Order by specificity (direct ref > panel base-ref > mpn > value > footprint),
    // preserving user order within each specificity level.
    // Stored settings describe source parts. Only job rules address occurrences.
    const storedRef = tierName !== "job-override" && targets.sourceRef != null;
    let best = null, bestPrio = Infinity;
    for (const r of rules) {
      if (r[field] === undefined) continue;
      const basePrio = MATCH_PRIORITY[r.match] ?? 99;
      if (basePrio >= bestPrio) continue;
      const target = storedRef && r.match === "ref" ? targets.sourceRef : targets[r.match];
      const hitKind = matchCompiled(r._compiled, target, r.match, targets.baseRef);
      if (!hitKind) continue;
      const prio = (r.match === "ref" && hitKind === 2) ? 0.5 : basePrio;
      if (prio < bestPrio) {
        best = r;
        bestPrio = prio;
        if (prio === 0) break;
      }
    }
    return best ? {...stripCompiled(best), source: tierName, assembler: assemblerId} : null;
  }

  function effectiveOffset(rule, side, bottomOffsetSign) {
    if (!rule) return 0;
    if (side === "Bottom" && finite(rule.bottomOffset)) return rule.bottomOffset;
    return side === "Bottom" ? rule.offset * (bottomOffsetSign === -1 ? -1 : 1) : rule.offset;
  }

  function matchTargets({item, def, fp, sourceRef}, panelRefs = null) {
    return {
      sourceRef,
      baseRef: panelRefs?.has(sourceRef?.toLowerCase()) ? null : sourceRef,
      ref: item?.ref || "",
      mpn: extractMpn(item, def),
      value: item?.value != null ? String(item.value) : "",
      footprint: fp?.name || def?.footprintName || ""
    };
  }

  // The first tier's most specific rule that sets a centroid (job > project > fab profile), or null.
  function centroidRule(targets, tiers, assemblerId) {
    for (const [tierName, rules] of tiers) {
      const hit = matchRuleTier(rules, targets, tierName, assemblerId, "centroid");
      if (hit) return hit;
    }
    return null;
  }

  // defs: the board's definitions, which say how a bottom footprint is drawn. part.def alone will do without mirrors.
  function resolveRotation(part, opts = {}, targets = matchTargets(part), defs) {
    const {item, def, side} = part;
    const resolvedSide = side || (item?.layer === "Bottom" ? "Bottom" : "Top");
    const profile = assembler(opts.assembler ?? opts.pnpAssembler ?? "none");
    const bottomConvention = bottomConventionOf(opts.bottomConvention) ?? profile.bottomConvention;
    const direction = (opts.direction === "cw" || opts.direction === "ccw") ? opts.direction : profile.direction;
    const angleRange = ANGLE_RANGES.includes(opts.angleRange) ? opts.angleRange : profile.angleRange;
    const bottomOffsetSign = (opts.bottomOffsetSign === -1 || opts.bottomOffsetSign === 1)
      ? opts.bottomOffsetSign
      : (bottomConventionOf(opts.bottomConvention) ? defaultBottomOffsetSign(bottomConvention) : profile.bottomOffsetSign);

    // Counter-clockwise seen from the top, as Altium and KiCad state it for both sides.
    const baseRotation = globalThis.Waffle.pcbMirror.angleAt(def, defs, item?.angle, {layer: resolvedSide});
    let sideRotation = baseRotation;
    if (resolvedSide === "Bottom") {
      if (bottomConvention === "bottom-view-mirror") sideRotation = normalizeAngle(180 - baseRotation, "[0,360)");
      else if (bottomConvention === "top-view-add180") sideRotation = normalizeAngle(baseRotation + 180, "[0,360)");
    }
    if (direction === "cw") sideRotation = normalizeAngle(-sideRotation, "[0,360)");

    // Tier precedence: component param > call-site overrides > project overrides > fab-profile overrides > assembler built-in table.
    const tiers = opts._compiledTiers || buildTiers(opts, profile);

    let totalOffset = 0;
    let winningRule = null;
    const appliedRules = [];

    const paramHit = componentParamOffset(item, def);
    if (paramHit) {
      totalOffset = effectiveOffset(paramHit, resolvedSide, bottomOffsetSign);
      winningRule = paramHit;
      appliedRules.push(paramHit);
    } else {
      for (const [tierName, rules] of tiers) {
        const hit = matchRuleTier(rules, targets, tierName, profile.id, "offset");
        if (!hit) continue;
        const delta = effectiveOffset(hit, resolvedSide, bottomOffsetSign);
        totalOffset += delta;
        appliedRules.push(hit);
        if (!winningRule) winningRule = hit;
        if (hit.mode !== "add") break;
      }
    }

    const signedOffset = direction === "cw" ? -totalOffset : totalOffset;
    const finalRotation = normalizeAngle(sideRotation + signedOffset, angleRange);
    const cleanOffset = Math.round(signedOffset * 1e6) / 1e6;
    return {
      baseRotation,
      sideRotation,
      offset: cleanOffset === 0 ? 0 : cleanOffset,
      rotation: finalRotation,
      rule: winningRule,
      rules: appliedRules,
      assembler: profile.id,
      bottomConvention,
      direction,
      angleRange
    };
  }

  // ---------------------------------------------------------------------------
  // Project / Fab Profile settings resolution
  function resolveProjectSettings(model, options = {}) {
    const project = model?.project;
    const doc = model?.doc;
    const notes = [];
    const projCfg = cleanSettings(project?.pickAndPlace, notes) || {};
    const docCfg = cleanSettings(doc?.pickAndPlace, notes) || {};
    const FP = globalThis.WaffleFabProfiles;
    const rawProfile = options.fabProfile ?? doc?.fabProfile ?? project?.fabProfile ?? null;
    const fabProfile = plain(rawProfile)
      ? (rawProfile.pickAndPlace ? rawProfile : (str(rawProfile.id) && FP?.get ? (FP.get(rawProfile.id) || rawProfile) : rawProfile))
      : (str(rawProfile) && FP?.get ? FP.get(rawProfile) : null);
    const profCfg = cleanSettings(fabProfile?.pickAndPlace, notes) || {};

    const centroidMode = CENTROID_MODE_IDS.has(options.pnpCentroid ?? options.centroidMode ?? options.centroid)
      ? (options.pnpCentroid ?? options.centroidMode ?? options.centroid)
      : (docCfg.centroidMode || projCfg.centroidMode || profCfg.centroidMode || "pad-bbox");

    const padFilter = PAD_FILTER_IDS.has(options.pnpPadFilter ?? options.padFilter)
      ? (options.pnpPadFilter ?? options.padFilter)
      : (docCfg.padFilter || projCfg.padFilter || profCfg.padFilter || "electrical");

    // Track which tier supplied assemblerId (0 = options, 1 = docCfg, 2 = projCfg,
    // 3 = profCfg, 4 = default) so lower-priority convention fields do not leak across
    // a higher-priority assembler switch.
    const optAsm = options.pnpAssembler ?? options.assembler;
    let assemblerId, asmTier;
    if (optAsm != null && optAsm !== "") {
      assemblerId = assembler(optAsm).id;
      asmTier = 0;
    } else if (docCfg.assembler) {
      assemblerId = docCfg.assembler;
      asmTier = 1;
    } else if (projCfg.assembler) {
      assemblerId = projCfg.assembler;
      asmTier = 2;
    } else if (profCfg.assembler) {
      assemblerId = profCfg.assembler;
      asmTier = 3;
    } else {
      assemblerId = "none";
      asmTier = 4;
    }

    const profile = assembler(assemblerId);
    const tierCfgs = [null, docCfg, projCfg, profCfg];
    const pickTier = (optVal, isValid, field, maxTier) => {
      if (isValid(optVal)) return {value: optVal, tier: 0};
      for (let t = 1; t <= Math.min(maxTier, 3); t++) {
        if (tierCfgs[t][field] !== undefined) return {value: tierCfgs[t][field], tier: t};
      }
      return null;
    };

    const convPick = pickTier(bottomConventionOf(options.pnpBottomConvention ?? options.bottomConvention), v => v !== undefined, "bottomConvention", asmTier);
    const bottomConvention = convPick ? convPick.value : profile.bottomConvention;
    const convTier = convPick ? convPick.tier : asmTier;

    const dirPick = pickTier(options.pnpDirection ?? options.direction, v => v === "cw" || v === "ccw", "direction", asmTier);
    const direction = dirPick ? dirPick.value : profile.direction;

    const rangePick = pickTier(options.pnpAngleRange ?? options.angleRange, v => ANGLE_RANGES.includes(v), "angleRange", asmTier);
    const angleRange = rangePick ? rangePick.value : profile.angleRange;

    const signPick = pickTier(options.pnpBottomOffsetSign ?? options.bottomOffsetSign, v => v === -1 || v === 1, "bottomOffsetSign", convTier);
    const bottomOffsetSign = signPick ? signPick.value : defaultBottomOffsetSign(bottomConvention);

    const provenance = typeof (options.pnpProvenance ?? options.provenance) === "boolean"
      ? !!(options.pnpProvenance ?? options.provenance)
      : !!(docCfg.provenance ?? projCfg.provenance ?? profCfg.provenance ?? false);

    const replaceProject = options.pnpReplaceProjectOverrides === true || options.replaceProjectOverrides === true;

    return {
      centroidMode,
      padFilter,
      assembler: assemblerId,
      bottomConvention,
      direction,
      angleRange,
      bottomOffsetSign,
      provenance,
      rotationOverrides: parseOverrides(options.pnpRotationOverrides ?? options.rotationOverrides),
      projectOverrides: replaceProject ? [] : [...(docCfg.overrides || []), ...(projCfg.overrides || [])],
      profileOverrides: profCfg.overrides || [],
      notes
    };
  }

  // ---------------------------------------------------------------------------
  // Full placement list computation & CSV formatter
  // The placed parts of every style, the dialog preview and panels: not do-not-populate, and
  // in the BOM (Altium places only Standard components; fab-outputs.js marks the rest notInBOM).
  function isPlaceablePart(p) {
    if (!p || p.notInBOM) return false;
    const {item, def, fp, side} = p;
    if (item?.virtual === true || def?.virtual === true || item?.excludeFromPos === true || def?.excludeFromPos === true) return false;
    const rawPads = Array.isArray(fp?.pads) ? fp.pads : [];
    const resolvedSide = side || (item?.layer === "Bottom" ? "Bottom" : "Top");
    for (const pad of rawPads) {
      const entry = classifyPad(pad, item, resolvedSide);
      if (entry && entry.kind !== "mechanical") return true;
    }
    return false;
  }

  function fittedPlacements(model) {
    return (model.parts || []).filter(p => !model.dnp?.has(p.item) && isPlaceablePart(p))
      .sort((a, b) => String(a.item.ref || "").localeCompare(String(b.item.ref || ""), "en", {numeric: true}));
  }

  function computePlacements(model, options = {}, rows) {
    const list = rows || fittedPlacements(model);
    // A panel has one CAM origin and CSV format, but each board owns its
    // placement rules. Compile them once per source for this computation.
    const instances = model.panel?.instances;
    const settings = new Map();
    function settingsFor(doc) {
      if (!settings.has(doc)) {
        const cfg = resolveProjectSettings({project: model.project, doc}, options);
        settings.set(doc, {cfg, rotOpts: {...cfg, _compiledTiers: buildTiers(cfg, assembler(cfg.assembler))}});
      }
      return settings.get(doc);
    }
    const primary = settingsFor(instances?.[0]?.board ?? model.doc);
    // Reserve even unpopulated occurrences so variant changes cannot redirect a job rule.
    const panelRefs = instances && primary.cfg.rotationOverrides.some(r => r.match === "ref")
      ? new Set(model.parts.map(p => p.item.ref.trim().toLowerCase())) : null;
    const F = globalThis.WaffleFabOutputs;
    const camOrigin = options.originPoint || (F?.originFor ? F.originFor(model, options) : [0, 0]);
    const projectPoint = options.projectCam || (F?.projectCam ? F.projectCam(camOrigin) : (pt => [pt[0] - camOrigin[0], camOrigin[1] - pt[1]]));
    const alternateDescription = globalThis.WaffleVariants?.appliedDescription?.(model.project, model.defs);

    const placements = [];
    let centroidShifted = 0, rotationAdjusted = 0, maxCentroidDeltaMm = 0;

    for (const part of list) {
      const {item, def, fp, side} = part;
      const layer = side === "Bottom" ? "Bottom" : "Top";
      const targets = matchTargets(part, panelRefs);
      const {cfg, rotOpts} = instances ? settingsFor(instances[part.instance - 1]?.board ?? model.doc) : primary;
      const centroidHit = centroidRule(targets, rotOpts._compiledTiers, cfg.assembler);
      const centroidInfo = padCentroid(item, fp, layer, {centroidMode: centroidHit?.centroid || cfg.centroidMode, padFilter: cfg.padFilter});
      const rotInfo = resolveRotation({...part, side: layer}, rotOpts, targets, model.defs);
      const cam = projectPoint(centroidInfo.at);
      const originCam = projectPoint(centroidInfo.origin);
      const dCamX = cam[0] - originCam[0], dCamY = cam[1] - originCam[1];
      const deltaDist = Math.hypot(dCamX, dCamY);
      const shifted = deltaDist > 1e-4;
      if (shifted) centroidShifted++;
      if (deltaDist > maxCentroidDeltaMm) maxCentroidDeltaMm = deltaDist;
      const adjusted = Math.abs(rotInfo.offset) > 1e-6 || Math.abs(rotInfo.rotation - rotInfo.baseRotation) > 1e-6;
      if (adjusted) rotationAdjusted++;

      const p = def?.parameters || {};
      const description = alternateDescription?.(item) ?? p.Description ?? p.DESCRIPTION ?? def?.description ?? def?.name ?? "";

      placements.push({
        item, def, fp, side: layer,
        ref: item.ref || "",
        value: item.value ?? "",
        footprint: fp?.name || def?.footprintName || "",
        description,
        mpn: targets.mpn,
        layer,
        origin: centroidInfo.origin,
        centroid: centroidInfo.at,
        centroidInfo,
        centroidRule: centroidHit,
        cam,
        originCam,
        centroidDelta: [Math.abs(dCamX) < 1e-12 ? 0 : dCamX, Math.abs(dCamY) < 1e-12 ? 0 : dCamY],
        centroidShifted: shifted,
        baseRotation: rotInfo.baseRotation,
        sideRotation: rotInfo.sideRotation,
        rotationOffset: rotInfo.offset,
        rotation: rotInfo.rotation,
        rotationRule: rotInfo.rule,
        rotationRules: rotInfo.rules,
        assembler: rotInfo.assembler,
        bottomConvention: rotInfo.bottomConvention
      });
    }

    const {cfg} = primary;
    return {
      placements,
      settings: cfg,
      stats: {
        components: placements.length,
        dnp: (model.parts || []).filter(p => model.dnp?.has(p.item)).length,
        notInBOM: (model.parts || []).filter(p => p.notInBOM).length,
        centroidMode: cfg.centroidMode,
        padFilter: cfg.padFilter,
        assembler: cfg.assembler,
        bottomConvention: cfg.bottomConvention,
        centroidShifted,
        rotationAdjusted,
        maxCentroidDeltaMm: Math.round(maxCentroidDeltaMm * 1e4) / 1e4
      }
    };
  }

  function ruleSummary(rule) {
    if (!rule) return "";
    const label = rule.note || (rule.source + ":" + rule.match + "=" + rule.pattern);
    return label;
  }

  // The same in a person's words, for the preview; the files keep the short form.
  function ruleWords(rule) {
    if (rule.source === "component") return "Set on the component";
    const from = {"job-override": "This export", "project-override": "This project", "profile-override": "Fab profile"}[rule.source] || "Assembler profile";
    return rule.note || from + ": " + ({ref: "reference", mpn: "MPN", value: "value", footprint: "footprint"}[rule.match] || rule.match) + " " + rule.pattern;
  }

  function rulesSummary(rules) {
    if (!Array.isArray(rules) || !rules.length) return "";
    return rules.map(ruleSummary).filter(Boolean).join(" + ");
  }

  function formatCsv(model, o, computed, helpers = {}) {
    const style = o.pnpStyle || "altium";
    const jlc = style === "jlc";
    const macrofab = style === "macrofab";
    const eurocircuits = style === "eurocircuits";
    const mil = !jlc && !eurocircuits && o.pnpUnits === "mil";
    const unit = mil ? "mil" : "mm";
    const prov = computed.settings.provenance === true;
    const fmtCoord = mm => mil ? fixed(mm * (1 / .0254), 2) : fixed(mm, 4) + (jlc ? "mm" : "");
    const fmtDelta = mm => fixed(mm, 4);
    const pad = n => String(n).padStart(2, "0");
    const d = o.date instanceof Date ? o.date : new Date();
    const commentFn = helpers.comment || (s => String(s || "").replace(/[^\x20-\x7e]/g, "?").replace(/[*%]/g, "_"));
    const originLabel = helpers.originText || "Board lower-left corner";

    const provHeaders = prov ? ["Centroid Source", "Centroid dX(mm)", "Centroid dY(mm)", "Base Rotation", "Rotation Offset", "Rotation Rule", "Centroid Mode"] : [];
    const provCells = r => prov ? [
      r.centroidInfo.source,
      fmtDelta(r.centroidDelta[0]),
      fmtDelta(r.centroidDelta[1]),
      trim(r.baseRotation, 2),
      trim(r.rotationOffset, 2),
      r.rotationRules?.length ? rulesSummary(r.rotationRules) : ruleSummary(r.rotationRule),
      r.centroidInfo.mode + (r.centroidRule ? " (" + ruleSummary(r.centroidRule) + ")" : "")
    ] : [];

    const lines = [];
    if (jlc) {
      lines.push(["Designator", "Mid X", "Mid Y", "Layer", "Rotation", ...provHeaders].join(","));
      for (const r of computed.placements) {
        const base = [csvCell(r.ref), fmtCoord(r.cam[0]), fmtCoord(r.cam[1]), r.layer, trim(r.rotation, 2)];
        if (prov) base.push(...provCells(r).map(csvCell));
        lines.push(base.join(","));
      }
    } else if (macrofab) {
      lines.push(["Designator", "X-Loc", "Y-Loc", "Rotation", "Side", "Footprint", "Value", "MPN", ...provHeaders].map(csvCell).join(","));
      for (const r of computed.placements) {
        lines.push([r.ref, fmtCoord(r.cam[0]), fmtCoord(r.cam[1]), trim(r.rotation, 2), r.layer, r.footprint, r.value, r.mpn, ...provCells(r)].map(csvCell).join(","));
      }
    } else if (eurocircuits) {
      lines.push(["Designator", "X", "Y", "Layer", "Rotation", "Footprint", "Value", ...provHeaders].map(csvCell).join(","));
      for (const r of computed.placements) {
        lines.push([r.ref, fmtCoord(r.cam[0]), fmtCoord(r.cam[1]), r.layer, trim(r.rotation, 2), r.footprint, r.value, ...provCells(r)].map(csvCell).join(","));
      }
    } else {
      // Standard Altium CSV layout
      lines.push(
        "Waffle Pick and Place Locations",
        csvCell(commentFn(model.doc?.name || "")),
        "",
        "=".repeat(120),
        "File Design Information:",
        "",
        "Date:       " + pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getFullYear() % 100),
        "Time:       " + pad(d.getHours()) + ":" + pad(d.getMinutes()),
        "Revision:   " + (globalThis.WaffleRevisionRecord.working(model.project)?.letter ?? "Not in VersionControl"),
        "Variant:    " + (model.project?.variantApplied?.name || "No variations"),
        "Units used: " + unit,
        "Origin:     " + originLabel,
        "",
        ["Designator", "Comment", "Layer", "Footprint", "Center-X(" + unit + ")", "Center-Y(" + unit + ")", "Rotation", "Description", ...provHeaders].map(csvCell).join(",")
      );
      for (const r of computed.placements) {
        lines.push([
          r.ref, r.value, r.layer + "Layer", r.footprint,
          fmtCoord(r.cam[0]), fmtCoord(r.cam[1]), trim(r.rotation, 2), r.description,
          ...provCells(r)
        ].map(csvCell).join(","));
      }
    }

    return {
      content: lines.join("\r\n") + "\r\n",
      stats: computed.stats,
      placements: computed.placements,
      warnings: computed.settings.notes
    };
  }

  // ---------------------------------------------------------------------------
  // Project / Fab Profile persistence helpers
  function setProjectSettings(project, settings) {
    if (!plain(project)) return null;
    const cleaned = cleanSettings(settings);
    if (cleaned) project.pickAndPlace = cleaned;
    else delete project.pickAndPlace;
    return cleaned;
  }

  function getProjectSettings(project) {
    return cleanSettings(project?.pickAndPlace) || {};
  }

  // ---------------------------------------------------------------------------
  // Interactive Overrides & Placement Preview Dialog (WaffleUIKit)
  async function openOverridesDialog(ctx, model, options = {}, onApply) {
    const domDoc = ctx?.container?.ownerDocument || globalThis.document;
    const K = await globalThis.WaffleLazy?.need?.("WaffleUIKit") || globalThis.WaffleUIKit;
    if (!domDoc || !K || !globalThis.WaffleShell?.dialog || ctx?.isCurrent?.() === false) return;

    const cfg = resolveProjectSettings(model, options);
    const hasExplicitOverrides = options.pnpRotationOverrides !== undefined || options.rotationOverrides !== undefined;
    const initialOverrides = hasExplicitOverrides
      ? (options.pnpReplaceProjectOverrides || options.replaceProjectOverrides
        ? parseOverrides(options.pnpRotationOverrides ?? options.rotationOverrides)
        : [...parseOverrides(options.pnpRotationOverrides ?? options.rotationOverrides), ...cfg.projectOverrides])
      : cfg.projectOverrides;
    const state = {
      centroidMode: cfg.centroidMode,
      padFilter: cfg.padFilter,
      assembler: cfg.assembler,
      bottomConvention: cfg.bottomConvention,
      provenance: cfg.provenance,
      overrides: initialOverrides.map(r => ({...r}))
    };

    // The rules and the preview repaint inside their sections.
    const rulesList = domDoc.createElement("div"), previewBody = domDoc.createElement("div");

    let bottomRow = null;

    function currentOptions() {
      return {
        ...options,
        pnpCentroid: state.centroidMode,
        pnpPadFilter: state.padFilter,
        pnpAssembler: state.assembler,
        pnpBottomConvention: state.bottomConvention,
        pnpProvenance: state.provenance,
        pnpRotationOverrides: state.overrides.map(r => ({...r})),
        pnpReplaceProjectOverrides: true
      };
    }

    function renderRules() {
      const list = rulesList;
      list.replaceChildren();
      if (!state.overrides.length) {
        list.append(K.empty({text: "No custom rotation overrides. Add a rule to override a refdes, footprint, MPN or value."}));
      } else {
        state.overrides.forEach((rule, idx) => {
          const matchSel = K.select([
            ["ref", "RefDes"], ["footprint", "Footprint"], ["mpn", "MPN"], ["value", "Value"]
          ], {
            value: rule.match, label: "Match field",
            onChange: v => { rule.match = v; renderPreview(); }
          });
          const patField = K.field({
            value: rule.pattern, placeholder: rule.match === "ref" ? "U1" : "SOT-23*", label: "Match pattern", doc: domDoc,
            onInput: v => { rule.pattern = v; renderPreview(); }
          });
          const offField = K.field({
            type: "number", value: rule.offset === undefined ? "" : String(rule.offset), unit: "°", label: "Rotation offset", doc: domDoc,
            onInput: v => {
              const trimmed = String(v).trim();
              const n = Number(trimmed);
              if (!trimmed) delete rule.offset;
              else if (Number.isFinite(n)) rule.offset = n;
              else return;
              renderPreview();
            }
          });
          const modeSel = K.select([
            ["replace", "Set"], ["add", "Add"]
          ], {
            value: rule.mode || "replace", label: "Rule mode",
            onChange: v => { rule.mode = v; renderPreview(); }
          });
          const centroidSel = K.select([["", "Export centroid"], ...CENTROID_MODES], {
            value: rule.centroid || "", label: "Rule centroid",
            onChange: v => { if (v) rule.centroid = v; else delete rule.centroid; renderPreview(); }
          });
          const delBtn = K.iconButton("delete", "Remove rule", {
            size: "sm", doc: domDoc,
            run: () => { state.overrides.splice(idx, 1); renderRules(); renderPreview(); }
          });
          list.append(K.toolbar([K.toolbarField("Match", matchSel), patField, "|", K.toolbarField("Rotation", offField), K.toolbarField("Mode", modeSel), "|", K.toolbarField("Centroid", centroidSel), delBtn], {label: "Override rule " + (idx + 1), wrap: true}));
        });
      }
    }
    const addBtn = K.button("Add rule", {
      variant: "quiet", size: "sm",
      run: () => {
        state.overrides.push({match: "footprint", pattern: "SOT-23*", offset: 180, mode: "replace"});
        renderRules();
        renderPreview();
      }
    });
    const rulesBox = K.section("Part overrides", {actions: [addBtn], note: "Set a rotation, a centroid or both. Specificity: RefDes > MPN > Value > Footprint. Supports * wildcards and /regex/."}, rulesList);

    function renderPreview() {
      const computed = computePlacements(model, currentOptions());
      const s = computed.stats;
      const PREVIEW_LIMIT = 100, NUMBERS = [3, 4, 6]; // X, Y and Rotation end-align
      const truncated = computed.placements.length > PREVIEW_LIMIT;
      const summaryText = s.components + " fitted" +
        (s.centroidShifted ? " · " + s.centroidShifted + " shifted from origin (max " + trim(s.maxCentroidDeltaMm, 3) + " mm)" : "") +
        (s.rotationAdjusted ? " · " + s.rotationAdjusted + " rotation-adjusted" : "") +
        (truncated ? " · showing first " + PREVIEW_LIMIT + " of " + computed.placements.length : "");

      const table = K.analysisTable(
        ["Ref", "Footprint", "Side", "X", "Y", "ΔCentroid", "Rotation", "Rule"],
        computed.placements.slice(0, PREVIEW_LIMIT),
        r => {
          const tr = domDoc.createElement("tr");
          const dStr = r.centroidShifted ? trim(r.centroidDelta[0], 3) + ", " + trim(r.centroidDelta[1], 3) : "0";
          const rotStr = r.rotationOffset
            ? trim(r.baseRotation, 1) + "° → " + trim(r.rotation, 1) + "° (" + (r.rotationOffset > 0 ? "+" : "") + trim(r.rotationOffset, 1) + "°)"
            : trim(r.rotation, 1) + "°";
          const cells = [
            r.ref,
            r.footprint,
            r.layer,
            fixed(r.cam[0], 3) + " mm",
            fixed(r.cam[1], 3) + " mm",
            r.centroidShifted ? K.badge(dStr, "info") : "—",
            r.rotationOffset ? K.badge(rotStr, "accent") : rotStr,
            (r.rotationRules?.length ? r.rotationRules : r.rotationRule ? [r.rotationRule] : []).map(ruleWords).join(", then ") || "—"
          ];
          for (let i = 0; i < cells.length; i++) {
            const td = domDoc.createElement("td");
            if (NUMBERS.includes(i)) td.className = "is-number";
            const cell = cells[i];
            if (typeof cell === "string") td.textContent = cell;
            else if (cell) td.append(cell);
            tr.append(td);
          }
          return tr;
        },
        {tableClass: "ui-table", labelledBy: previewBox.querySelector(".ui-section-title"), empty: "No fitted components on this board.", doc: domDoc}
      );
      table.querySelectorAll("th").forEach((th, i) => { if (NUMBERS.includes(i)) th.className = "is-number"; });
      const summary = domDoc.createElement("p");
      summary.className = "ui-section-note"; summary.textContent = summaryText;
      const previewContent = [summary, table];
      if (truncated && K.statusLine) {
        previewContent.push(K.statusLine("Showing first " + PREVIEW_LIMIT + " of " + computed.placements.length + " fitted components. Export CSV to inspect all rows."));
      }
      previewBody.replaceChildren(...previewContent);
    }
    const previewBox = K.section("Placement preview", {}, previewBody);

    const centroidSel = K.select(CENTROID_MODES, {
      value: state.centroidMode, label: "Centroid mode",
      onChange: v => { state.centroidMode = v; renderPreview(); }
    });
    const padFilterSel = K.select(PAD_FILTERS, {
      value: state.padFilter, label: "Pad selection",
      onChange: v => { state.padFilter = v; renderPreview(); }
    });
    const asmSel = K.select(ASSEMBLER_OPTIONS, {
      value: state.assembler, label: "Assembler profile",
      onChange: v => {
        state.assembler = v;
        state.bottomConvention = assembler(v).bottomConvention;
        bottomSel.value = state.bottomConvention;
        if (bottomRow) bottomRow.hidden = v !== "custom";
        renderPreview();
      }
    });
    const bottomSel = K.select(BOTTOM_CONVENTIONS, {
      value: state.bottomConvention, label: "Bottom-side rotation",
      onChange: v => { state.bottomConvention = v; renderPreview(); }
    });
    const provCheck = K.checkbox("Include centroid delta and rotation offset columns in CSV", {
      checked: state.provenance,
      onChange: v => { state.provenance = v; }
    });

    bottomRow = K.propRow("Bottom rotation", bottomSel);
    bottomRow.hidden = state.assembler !== "custom";
    const settingsBox = K.section("Centroid and assembler", {},
      K.propRow("Centroid", centroidSel),
      K.propRow("Pads", padFilterSel),
      K.propRow("Assembler", asmSel),
      bottomRow,
      K.propRow("Provenance", provCheck)
    );

    renderRules();
    renderPreview();

    const saveToProject = () => {
      if (!ctx?.project || ctx.isCurrent?.() === false) return;
      const valid = state.overrides.map(r => cleanRule(r)).filter(Boolean);
      const prev = getProjectSettings(ctx.project);
      const prevConv = prev.bottomConvention || assembler(prev.assembler || "none").bottomConvention;
      const next = {
        ...prev,
        centroidMode: state.centroidMode,
        padFilter: state.padFilter,
        assembler: state.assembler,
        bottomConvention: state.bottomConvention,
        provenance: state.provenance,
        overrides: valid
      };
      if (prevConv !== state.bottomConvention) delete next.bottomOffsetSign;
      if (typeof ctx.edit === "function") {
        if (ctx.edit(() => setProjectSettings(ctx.project, next), "Update pick-and-place settings", [{fields: ["pickAndPlace"]}]) === false) return;
      } else {
        setProjectSettings(ctx.project, next);
      }
      ctx.info?.("Saved pick-and-place settings to project.");
    };

    const actions = [];
    if (ctx?.project) {
      actions.push({label: "Save to project", role: "utility", run: () => { saveToProject(); return false; }});
    }
    actions.push(
      {label: "Cancel", role: "dismiss"},
      {
        label: "Apply",
        role: "primary",
        run: () => {
          if (ctx?.isCurrent?.() === false) return;
          const valid = state.overrides.map(r => cleanRule(r)).filter(Boolean);
          onApply?.({
            pnpCentroid: state.centroidMode,
            pnpPadFilter: state.padFilter,
            pnpAssembler: state.assembler,
            pnpBottomConvention: state.bottomConvention,
            pnpProvenance: state.provenance,
            pnpRotationOverrides: valid,
            pnpReplaceProjectOverrides: true
          });
        }
      }
    );

    const dlg = globalThis.WaffleShell.dialog({
      title: "Pick-and-place centroids and rotation offsets",
      size: "large",
      labelWidth: 120,
      body: [settingsBox, rulesBox, previewBox],
      actions,
      doc: domDoc
    });
    return dlg;
  }

  return Object.freeze({
    CENTROID_MODES,
    PAD_FILTERS,
    BOTTOM_CONVENTIONS, bottomConventionOf,
    ANGLE_RANGES,
    ASSEMBLERS,
    ASSEMBLER_OPTIONS,
    assembler,
    assemblerForVendor,
    normalizeAngle,
    normalizePackageName,
    matchPattern,
    cleanRule,
    cleanSettings,
    parseOverrides,
    formatOverrides,
    padCentroid,
    resolveRotation,
    resolveProjectSettings,
    fittedPlacements,
    computePlacements,
    formatCsv,
    setProjectSettings,
    getProjectSettings,
    openOverridesDialog
  });
})();
