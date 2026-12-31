"use strict";
// Schematic → SPICE netlist for the SPICE extension. DOM-free: takes plain data from the public API
// and returns netlist text, notes, and a model-ladder coverage report (docs/design/spice-models.md §3).
(function () {
  const S = typeof require === "function" ? require("./spice.js") : globalThis.WaffleSpice;
  let M = null, V = null;
  const models = () => (M = M || (typeof require === "function" ? require("./models.js") : globalThis.WaffleSpiceModels));
  const vendor = () => (V = V || (typeof require === "function" ? require("./vendor.js") : globalThis.WaffleSpiceVendor));
  const key = k => String(k).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const ALIASES = {
    model: ["SPICE", "SPICEMODEL", "SIMMODEL", "SIMVALUE"], prefix: ["SPICEPREFIX", "SIMPREFIX", "SIMDEVICE"],
    pins: ["SPICEPINS", "SIMPINS", "SPICEPINMAP"], lib: ["SPICELIB", "SPICEMODELTEXT", "SIMLIB"],
    exclude: ["SPICEEXCLUDE", "EXCLUDEFROMSIMULATION", "SIMEXCLUDE"], enable: ["SIMENABLE", "SPICEENABLE"],
    dc: ["DC", "SPICEDC"], ac: ["AC", "ACMAGNITUDE", "SPICEAC"], acPhase: ["ACPHASE"],
    pulse: ["PULSE"], sin: ["SIN", "SINE"], pwl: ["PWL"], exp: ["EXP"]
  };
  const truthy = v => /^(1|y|yes|true|t|on|x)$/i.test(String(v ?? "").trim());
  const falsy = v => /^(0|n|no|false|f|off)$/i.test(String(v ?? "").trim());
  function lookup(params) {
    const m = new Map();
    for (const [k, v] of Object.entries(params || {})) if (v != null && typeof v !== "object") m.set(key(k), String(v));
    return f => { for (const a of ALIASES[f]) if (m.has(a)) return m.get(a); return null; };
  }
  const hasModelParams = get => ["model", "prefix", "pins", "lib"].some(f => (get(f) ?? "").trim() !== "");

  // Generic (Waffle approximation): rounded typical values, not vendor models or datasheet-fitted.
  const MODELS = {
    D: "D(IS=1e-14)", "1N4148": "D(IS=2.7n N=1.8 RS=0.6 CJO=2p BV=100 IBV=1u)", "1N914": "D(IS=2.7n N=1.8 RS=0.6 CJO=2p BV=100 IBV=1u)",
    "1N4001": "D(IS=15n N=1.95 RS=0.03 CJO=25p BV=60 IBV=5u)", "1N4007": "D(IS=15n N=1.95 RS=0.03 CJO=15p BV=1000 IBV=5u)",
    "1N5819": "D(IS=10u N=1.05 RS=0.04 CJO=100p BV=40 IBV=1m)", "BAT54": "D(IS=0.1u N=1.0 RS=2 CJO=10p BV=30 IBV=1u)",
    LED: "D(IS=1e-19 N=1.9 RS=2)", "BZX84C5V1": "D(IS=1e-14 RS=1 BV=5.1 IBV=5m)", "ZENER": "D(IS=1e-14 RS=1 BV=5.1 IBV=5m)",
    NPN: "NPN(IS=1e-14 BF=100)", PNP: "PNP(IS=1e-14 BF=100)",
    "2N3904": "NPN(IS=6f BF=200 BR=4 VAF=100)", "2N2222": "NPN(IS=15f BF=200 BR=6 VAF=100)", "BC547": "NPN(IS=7f BF=300 BR=5 VAF=60)", "MMBT3904": "NPN(IS=6f BF=200 BR=4 VAF=100)",
    "2N3906": "PNP(IS=2f BF=180 BR=4 VAF=40)", "BC557": "PNP(IS=7f BF=250 BR=5 VAF=45)", "MMBT3906": "PNP(IS=2f BF=180 BR=4 VAF=40)",
    NMOS: "NMOS(VTO=1 KP=0.1)", PMOS: "PMOS(VTO=-1 KP=0.05)", "2N7000": "NMOS(VTO=2 KP=0.2 LAMBDA=0.01)", "BSS138": "NMOS(VTO=1.3 KP=0.3 LAMBDA=0.01)",
    "BSS84": "PMOS(VTO=-1.6 KP=0.1 LAMBDA=0.01)"
  };
  const MODEL_INFO = Object.fromEntries(Object.keys(MODELS).map(k => [k, {rung: "Generic", label: "Generic (Waffle approximation)", src: "default",
    note: /^(D|LED|ZENER|NPN|PNP|NMOS|PMOS)$/.test(k) ? "generic device model with Waffle default values" : "rounded typical values under the part number; not the vendor's model and not checked against its datasheet"}]));
  const SUBCKTS = {OPAMP: {ports: ["inp", "inn", "out"], text: ".subckt OPAMP inp inn out\nRin inp inn 10meg\nG1 0 p inp inn 1\nR1 p 0 100k\nC1 p 0 159.155n\nE1 o 0 p 0 1\nRo o out 10\n.ends OPAMP"}};
  const SRC_ROLES = {V: [["+", "P", "POS", "PLUS", "1"], ["-", "N", "NEG", "MINUS", "2"]], I: [["+", "P", "POS", "1"], ["-", "N", "NEG", "2"]]};
  const BULK_ROLE = ["B", "BULK", "SUB", "SUBSTRATE"];
  function roleListFor(k) {
    if (SRC_ROLES[k]) return SRC_ROLES[k];
    const SYN = models().SYN;
    if (k === "D") return [SYN.A, SYN.K];
    if (k === "Q") return [SYN.C, SYN.B, SYN.E];
    if (k === "M") return [SYN.D, SYN.G, SYN.S, BULK_ROLE];
    if (k === "J") return [SYN.D, SYN.G, SYN.S];
    if (k === "OPAMP") return [SYN["IN+"], SYN["IN-"], SYN.OUT];
    return null;
  }
  const GROUND = /^(0|gnd|agnd|dgnd|pgnd|sgnd|ground|earth)$/i;
  const NON_SIM = /^(J|P|CN|CON|TP|MH|H|FID|LOGO|SW|S|K|Y|XTAL|F|FB|RV|VR|POT|T|TR|BZ|LS|MK|E|G|ANT|NT|JP)$/;
  const NOTHING = {J: "connector", P: "connector", CN: "connector", CON: "connector", TP: "test point", MH: "mounting hole", H: "mounting hole", FID: "fiducial", LOGO: "logo", JP: "jumper", ANT: "antenna"};
  const PASSIVE_LABEL = {R: "resistor ", C: "capacitor ", L: "inductor "};
  const safeName = t => String(t).replace(/[^A-Za-z0-9_.+\-]/g, "_");
  const WHICH_PIN = "cannot tell which pin is which (name the pins or set Spice.Pins)";
  const padBulk = (letter, nodes) => (letter === "M" && nodes?.length === 3 ? [...nodes, nodes[2]] : nodes);
  const letterFromAlpha = (alpha, allowX) => (alpha === "LED" || /^(ZD|DZ)$/.test(alpha) ? "D"
    : allowX && /^(U|IC|A|OA)$/.test(alpha) ? "X" : allowX && /^(B|BT|BAT)$/.test(alpha) ? "V"
    : (allowX ? alpha.length === 1 : "DQMRCLVI".includes(alpha)) ? alpha : "");

  function cleanValue(v, letter) {
    let s = String(v ?? "").trim().split(/[\s/,;]+(?=\d+%|±)/)[0].replace(/\s+/g, "").replace(/[Ωω]|ohms?$/gi, "").replace(/[µμ]/g, "u");
    s = s.replace(/^(\d+)([kKmMuUnNpPgGrR])(\d+)/, (_, a, u, b) => a + "." + b + (/[rR]/.test(u) ? "" : u));
    if (letter === "C") s = s.replace(/F$/, "");
    if (letter === "L") s = s.replace(/[Hh]$/, "");
    s = s.replace(/^([\d.]+(?:e[+-]?\d+)?)M(?![A-Za-z])/, "$1meg");
    return Number.isFinite(S.num(s)) ? s : null;
  }

  // Merge multi-unit components (e.g. dual op-amp) by designator, keeping each pin's connected net.
  function mergeUnits(list) {
    const out = [], by = new Map();
    for (const c of list) {
      const k = String(c.ref || "").toUpperCase(), first = by.get(k);
      if (!first || !k) { const copy = {...c, pins: (c.pins || []).map(p => ({...p}))}; out.push(copy); if (k) by.set(k, copy); continue; }
      for (const p of c.pins || []) {
        const q = first.pins.find(x => String(x.number) === String(p.number));
        if (!q) first.pins.push({...p});
        else if (/^NC_/.test(String(q.net)) && !/^NC_/.test(String(p.net))) q.net = p.net;
      }
    }
    return out;
  }

  const normAssign = a => {
    if (!a || typeof a !== "object") return null;
    if (typeof a.exclude === "string") return {exclude: a.exclude.slice(0, 200) || "excluded"};
    if (a.model && typeof a.model === "object") {
      if (a.model.kind === "none") return {exclude: String(a.model.reason || "excluded").slice(0, 200)};
      return a.model.kind === "template" && a.model.id ? {template: String(a.model.id), params: a.params || {}, check: a.check || null} : null;
    }
    return typeof a.template === "string" ? {template: a.template, params: a.params || {}, check: a.check || null} : null;
  };

  function defSpiceModel(def) {
    if (!def || typeof def !== "object") return null;
    let raw = def.spiceModel;
    if (!raw && Array.isArray(def.models)) {
      const sim = def.models.find(m => m && typeof m === "object" && /^sim$/i.test(m.type || "") && m.current)
        || def.models.find(m => m && typeof m === "object" && /^sim$/i.test(m.type || ""));
      if (sim) {
        const p = sim.parameters && typeof sim.parameters === "object" ? sim.parameters : {};
        raw = {name: sim.name || p.name || p.subckt || "", kind: p.kind || "", subckt: p.subckt || "",
          modelText: p.modelText || p.text || sim.text || "", file: p.file || sim.dataFiles?.[0]?.entity || "", pinMap: sim.pinMap || {}};
      }
    }
    if (!raw) return null;
    if (typeof raw === "string") { const s = raw.trim(); return s ? {name: s, kind: "builtin", subckt: "", modelText: "", file: "", pinMap: {}} : null; }
    if (typeof raw !== "object") return null;
    const pinMap = {};
    for (const [k, v] of Object.entries(raw.pinMap || {})) {
      const kk = String(k ?? "").trim(), vv = Array.isArray(v) ? String(v.find(x => String(x ?? "").trim()) ?? "").trim() : String(v ?? "").trim();
      if (kk && vv) pinMap[kk] = vv;
    }
    const res = {
      name: String(raw.name || raw.subckt || "").trim(), kind: typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "",
      subckt: String(raw.subckt || "").trim(), modelText: typeof raw.modelText === "string" ? raw.modelText : typeof raw.text === "string" ? raw.text : "",
      file: String(raw.file || "").trim(), pinMap, pinTies: raw.pinTies && typeof raw.pinTies === "object" ? {...raw.pinTies} : {},
      modelRef: String(raw.modelRef || raw.sha256 || "").trim(), units: raw.units === "whole-part" ? "whole-part" : "per-unit"
    };
    return res.name || res.subckt || res.modelText.trim() || res.file || res.modelRef ? res : null;
  }

  function parseLibBlocks(text, libText, userModels, userModelTypes, userSubckts, warnings) {
    if (!text?.trim()) return;
    const rep = vendor().importText(text.replace(/\r\n?/g, "\n"));
    if (!rep.ok) { warnings?.push("Skipped SPICE model library: " + (rep.error || "rejected by sanitizer")); return; }
    if (rep.text && !libText.includes(rep.text)) libText.push(rep.text);
    for (const m of rep.models) { const u = m.name.toUpperCase(); userModels.add(u); userModelTypes.set(u, m.type.toUpperCase()); }
    for (const s of rep.subckts) userSubckts.set(s.name.toUpperCase(), s.ports);
  }

  function exportNetlist(input) {
    const warnings = [], omitted = [], elements = [], used = new Set(), libText = [], nodeMap = Object.create(null);
    const taken = new Map(), occupied = new Set(["0"]), coverage = [], tplModels = new Map();
    const partsById = new Map((input.parts || []).map(p => [p.id, p]));
    const partsByRef = new Map((input.parts || []).map(p => [String(p.ref).toUpperCase(), p]));
    const defs = new Map((input.defs || []).map(d => [d.id, d])), assign = input.assign || {};
    const node = net => {
      if (GROUND.test(String(net))) return "0";
      if (taken.has(net)) return taken.get(net);
      let s = safeName(net) || "N", k = s, i = 2;
      while (occupied.has(k.toLowerCase())) k = s + "_" + i++;
      occupied.add(k.toLowerCase()); taken.set(net, k); nodeMap[k] = net; return k;
    };
    const userModels = new Set(), userModelTypes = new Map(), userSubckts = new Map();
    const simModelTexts = input.simModels && typeof input.simModels === "object" ? input.simModels : {};
    const info = mergeUnits(input.netlist?.components || []).map(c => {
      const part = partsById.get(c.id) || partsByRef.get(String(c.ref).toUpperCase()) || {}, def = defs.get(part.def) || {};
      const own = {...(part.parameters || {}), ...((input.overrides || {})[String(c.ref).toUpperCase()] || {})};
      const params = {...(def.parameters || {}), ...own}, get = lookup(params), lib = get("lib"), defSp = defSpiceModel(def);
      if (lib) parseLibBlocks(lib.includes("\n") ? lib : lib.replace(/\|\||\|/g, m => (m === "||" ? "||" : "\n")), libText, userModels, userModelTypes, userSubckts, warnings);
      const refText = defSp && !defSp.modelText && defSp.modelRef ? simModelTexts[defSp.modelRef] || simModelTexts[defSp.modelRef.replace(/^sha256:/, "")] || "" : "";
      if (defSp?.modelText || refText) parseLibBlocks(defSp.modelText || refText, libText, userModels, userModelTypes, userSubckts, warnings);
      return {c, part, def, defSp, get, params, own: lookup(own), base: lookup(def.parameters || {})};
    });
    const knownModel = m => userModels.has(String(m).toUpperCase()) || Object.hasOwn(MODELS, String(m).toUpperCase());
    const modelType = m => { const u = String(m).toUpperCase(); return userModelTypes.get(u) || (userModels.has(u) ? null : (MODELS[u] || "").replace(/\(.*$/, "")); };
    // The generic model of a part that names none known here; "" when the part does not say which kind of transistor it is.
    const KINDS = {Q: {N: "NPN", P: "PNP"}, M: {N: "NMOS", P: "PMOS"}};
    const fallbackModel = (letter, alpha, c, def, params) => letter === "D" ? (alpha === "LED" ? "LED" : "D") : KINDS[letter]?.[models().polarity(c, def, params)] || "";
    const unknownKind = letter => "the part does not say whether it is " + (letter === "Q" ? "NPN or PNP" : "N-channel or P-channel") + " (add it to the value or description, or choose a model)";

    for (const {c, part, def, defSp, get, params, own, base} of info) {
      const ref = String(c.ref || "?"), alpha = (ref.match(/^[A-Za-z]+/)?.[0] || "").toUpperCase(), value = String(c.value ?? part.value ?? "");
      const fnOf = new Map((def.pins || []).filter(p => p?.fn).map(p => [String(p.number), p]));
      const pins = (c.pins || []).map(p => { const f = fnOf.get(String(p.number)); return f && !p.fn ? {...p, fn: String(f.fn), unit: f.unit || 0} : p; });
      if (!pins.length) continue;

      const normal = s => String(s || "").toUpperCase().replace(/[−–]/g, "-").replace(/\s+/g, "");
      const byRole = words => words.map(w => pins.find(p => p.fn && normal(p.fn) === w)).find(Boolean) || words.map(w => pins.find(p => normal(p.name) === w)).find(Boolean);
      const byNumber = w => pins.find(p => String(p.number).toUpperCase() === w);
      const byWord = w => byNumber(w) || byRole([normal(w)]);
      const byName = w => byRole([normal(w)]) || byNumber(w);
      const rolePins = (k, need) => {
        const r = roleListFor(k); if (!r) return null;
        const found = r.map(alts => byRole(alts) || alts.map(byNumber).find(Boolean));
        return found.slice(0, need).every(Boolean) ? found.filter(Boolean) : null;
      };
      const subcktFallback = (up, ports) => {
        const mapped = ports.map(port => byName(normal(port)));
        return (up === "OPAMP" && !userSubckts.has(up) ? rolePins("OPAMP", 3) : null)
          || (mapped.every(Boolean) && new Set(mapped).size === ports.length ? mapped : null)
          || (pins.length === ports.length ? pins : null);
      };
      const dupPin = list => {
        const seen = new Set();
        for (const p of list) {
          if (typeof p === "string") continue;
          const k = p.number == null ? p : String(p.number);
          if (seen.has(k)) return p;
          seen.add(k);
        }
        return null;
      };
      const elName = letter => (ref.toUpperCase().startsWith(letter) ? "" : letter) + safeName(ref);
      const entry = {ref, value, part: part.id || c.id, def: part.def || null, pins: "0/" + pins.length};
      const finish = (rung, o) => coverage.push({...entry, rung, ...o});
      const emit = (line, rung, o) => { elements.push({ref, line, ...(rung ? {rung} : {})}); finish(rung || "Vendor", o); };
      const skip = (reason, rung = "Missing", o = {}) => {
        omitted.push({ref, reason, rung});
        finish(rung, {model: "—", reason, ...o, ...(rung === "Missing" ? {suggest: o.suggest !== undefined ? o.suggest : models().suggest(c, def, alpha)} : {})});
      };

      if (input.fitted?.[ref.toUpperCase()] === false) { skip("not fitted" + (input.variant ? " in " + input.variant : ""), "Excluded"); continue; }
      const partAssign = normAssign(assign["part:" + entry.part]) || normAssign(part.sim);
      const defAssign = normAssign(assign["def:" + entry.def]) || normAssign(def.sim);
      if (partAssign) { if (partAssign.exclude) skip(partAssign.exclude, "Excluded", {source: "assigned"}); else template(partAssign, "assigned"); continue; }
      if (truthy(get("exclude")) || falsy(get("enable"))) { skip("excluded from simulation", "Excluded"); continue; }
      if (!hasModelParams(own) && defAssign) { if (defAssign.exclude) skip(defAssign.exclude, "Excluded", {source: "component"}); else template(defAssign, "component"); continue; }
      if (!hasModelParams(own) && defSp) { librarySpice(defSp); continue; }
      const ph = def.generic?.role === "placeholder" ? models().PLACEHOLDER[def.generic.family] : null;
      if (ph && !hasModelParams(get)) { template({template: ph, params: models().fromPart(ph, c, def, params)}, "placeholder"); continue; }
      legacy();

      function librarySpice(sp) {
        const mapEntries = Object.entries(sp.pinMap || {});
        const pinForNode = targets => {
          const want = targets.map(normal);
          for (const [symPin, spNode] of mapEntries) if (want.includes(normal(spNode))) { const hit = byWord(String(symPin).toUpperCase()); if (hit) return hit; }
          return null;
        };
        const subCand = (sp.subckt || sp.name || "").trim(), subUp = subCand.toUpperCase();
        const modCand = (sp.name || "").trim(), modUp = modCand.toUpperCase();
        const isSubckt = sp.kind === "subckt" || (!sp.kind && (userSubckts.has(subUp) || !!SUBCKTS[subUp])) || (sp.kind === "builtin" && !!SUBCKTS[subUp]);
        if (isSubckt) {
          const ports = userSubckts.get(subUp) || SUBCKTS[subUp]?.ports;
          if (!ports?.length) { skip("library SPICE model has no .subckt " + (subCand || "(empty)")); return; }
          const tieEntries = Object.entries(sp.pinTies || {});
          const tieFor = k => tieEntries.find(([x]) => String(x).toUpperCase() === String(k).toUpperCase());
          const tiedNet = target => { const t = String(target || "").trim(); if (!t) return null; if (/^(0|gnd)$/i.test(t)) return "0"; const tp = byWord(t.toUpperCase()); return tp ? node(tp.net) : null; };
          let nodes = null;
          if (mapEntries.length || tieEntries.length) {
            const portNorms = new Set(ports.map(normal));
            const fromMap = ports.map((port, idx) => {
              const pos = String(idx + 1), usePos = !portNorms.has(pos);
              const exact = pinForNode([port]) || (usePos ? pinForNode([pos]) : null);
              if (exact) return exact;
              const tie = tieFor(port) || (usePos ? tieFor(pos) : null);
              return tie ? tiedNet(tie[1]) : null;
            });
            if (!fromMap.every(Boolean)) { skip("library SPICE pinMap is missing subcircuit port(s): " + ports.filter((_, i) => !fromMap[i]).join(", ")); return; }
            const dup = dupPin(fromMap);
            if (dup) { skip("library SPICE pinMap repeats pin " + dup.number + "."); return; }
            nodes = fromMap;
          } else nodes = subcktFallback(subUp, ports);
          if (!nodes || nodes.length !== ports.length) { skip("cannot map pins to library .subckt " + subCand); return; }
          if (!userSubckts.has(subUp)) used.add("SUB:" + subUp);
          const rung = userSubckts.has(subUp) ? "Vendor" : "Generic";
          const netOfPin = p => !p ? "0" : typeof p === "string" ? p : ((/^NC_/.test(String(p.net)) && tieFor(p.number) && tiedNet(tieFor(p.number)[1])) || node(p.net));
          emit(elName("X") + " " + nodes.map(netOfPin).join(" ") + " " + subCand, rung,
            {model: userSubckts.has(subUp) ? "subcircuit " + subCand + " (library model)" : subCand + " (library builtin)", pins: nodes.length + "/" + pins.length, source: "library"});
          return;
        }
        const mType = modelType(modUp) || "";
        const letter = (mType === "D" ? "D" : /^(NPN|PNP)$/.test(mType) ? "Q" : /^(NMOS|PMOS|VDMOS)$/.test(mType) ? "M" : /^(NJF|PJF)$/.test(mType) ? "J" : "") || letterFromAlpha(alpha, false);
        if (!letter) { skip("cannot determine SPICE element type for library model " + (modCand || "(empty)")); return; }
        const need = "QMJ".includes(letter) ? 3 : 2;
        let nodes = null;
        if (mapEntries.length) {
          const fromMap = (roleListFor(letter) || [["1"], ["2"], ["3"], ["4"]]).map((alts, idx) => pinForNode(alts) || pinForNode([String(idx + 1)]));
          if (fromMap.slice(0, need).every(Boolean)) nodes = fromMap.filter(Boolean);
        }
        nodes = padBulk(letter, nodes || rolePins(letter, need) || (pins.length >= need ? pins.slice(0, letter === "M" ? Math.min(4, pins.length) : need) : null));
        if (!nodes || nodes.some(p => !p)) { skip("cannot map pins for library SPICE model " + modCand); return; }
        let tail = modCand, rung = "Vendor", label = modCand + " (library model)";
        if ("RCL".includes(letter) && !knownModel(modUp)) {
          const v = cleanValue(modCand || value, letter);
          if (!v) { skip("library SPICE value \"" + modCand + "\" is not a number"); return; }
          tail = v; rung = "Primitive"; label = PASSIVE_LABEL[letter] + v + " (library)";
        } else if (!userModels.has(modUp)) {
          if (MODELS[modUp]) { used.add("MOD:" + modUp); rung = "Generic"; label = modCand + " (library builtin)"; }
          else {
            const fb = fallbackModel(letter, alpha, {...c, value: value + " " + modCand}, def, params);
            if (!fb) { skip("library SPICE model " + (modCand || "(empty)") + " is not defined" + (KINDS[letter] ? ", and " + unknownKind(letter) : "")); return; }
            warnings.push(ref + ": no library model " + modCand + "; using generic " + fb + ".");
            used.add("MOD:" + fb); tail = fb; rung = "Generic"; label = fb + " (" + MODEL_INFO[fb].label + ")";
          }
        }
        emit(elName(letter) + " " + nodes.map(p => node(p.net)).join(" ") + " " + tail, rung, {model: label, pins: nodes.length + "/" + pins.length, source: "library"});
      }

      function template(a, source) {
        const Mo = models(), found = Mo.template(a.template);
        if (found.error) { skip(found.error, "Missing", {source}); return; }
        const t = found.t, map = Mo.mapPins(t, pins);
        if (!map || map.missing) { skip("cannot tell which pin is " + (map?.missing || "which") + " for the " + t.id + " template (map the pins in the model wizard)", "Missing", {source, suggest: t.id}); return; }
        const real = p => p && !/^NC_/.test(String(p.net)), u0 = map.units[0];
        const have = new Set(t.roles.map(r => r[0]).filter(r => u0[r] && (r === "OE#" ? real(u0[r]) : (t.perUnit?.includes(r) || t.roles.find(x => x[0] === r)[1] ? true : real(u0[r])))));
        const inst = Mo.instantiate(t, a.params, have);
        if (inst.error) { skip(inst.error + " (" + t.id + ")", "Missing", {source, suggest: t.id}); return; }
        const rung = Mo.rungOf(t, inst.recs, {placeholder: source === "placeholder", check: a.check}), letter = inst.letter, many = map.units.length > 1;
        map.units.forEach((u, i) => {
          const name = (ref.toUpperCase().startsWith(letter) && !many ? "" : letter) + safeName(ref) + (many ? "_" + String.fromCharCode(65 + i) : "");
          elements.push({ref, line: name + " " + inst.ports.map(r => node(u[r].net)).join(" ") + " " + inst.name, rung, template: t.id + "@" + t.v});
        });
        tplModels.set(inst.name, inst.model);
        const label = t.id + "@" + t.v, d = inst.defaults.length;
        finish(rung, {model: label + (rung === "Generic" && d ? ", " + d + " default" + (d === 1 ? "" : "s") : ""), template: label, defaults: d, defaultFields: inst.defaults, source, units: map.units.length,
          pins: map.mapped + "/" + pins.length, notes: inst.notes, notModelled: t.notModelled, ...(source === "placeholder" ? {placeholder: def.generic.family} : {})});
      }

      function legacy() {
        const model = get("model"), explicit = (get("prefix") || "").trim().toUpperCase()[0] || "";
        // A net tie is copper that joins its nets, so left out it would open them.
        if (!model && !explicit && (c.tied || alpha === "NT")) {
          const joined = (c.tied || [pins.map(p => String(p.number))]).map(list => [...new Set(pins.filter(p => list.includes(String(p.number))).map(p => node(p.net)))]);
          const links = joined.flatMap(nets => nets.slice(1).map(n => nets[0] + " " + n));
          links.forEach((l, i) => elements.push({ref, line: "R" + safeName(ref) + (links.length > 1 ? "_" + (i + 1) : "") + " " + l + " 1u", rung: "Primitive"}));
          finish("Primitive", {model: "net tie, joined by 1 µΩ", pins: pins.length + "/" + pins.length, source: c.tied ? "net tie" : "designator " + alpha}); return;
        }
        // A transistor is what its pins say: Q names a MOSFET as often as a bipolar one.
        const named = explicit || letterFromAlpha(alpha, true), letter = named === "Q" && !explicit && !rolePins("Q", 3) && rolePins("M", 3) ? "M" : named;
        if (letter === "M" && named === "Q" && /(?<![a-z])jfet(?![a-z])/i.test([def.name, value, def.description].join(" "))) { skip("no generic JFET model (add a Spice parameter)"); return; }
        if (!model && !explicit && (NON_SIM.test(alpha) || !"RCLVIDQMX".includes(letter || "?"))) {
          if (NOTHING[alpha] && !models().suggest(c, def, alpha)) { skip(NOTHING[alpha] + ": nothing to simulate", "Excluded"); return; }
          skip(letter && "EFGH".includes(letter) ? "a controlled source needs a Spice parameter" : "no simulation model (add a Spice parameter or use a generic model)"); return;
        }
        if (!"RCLVIDQMXEFGH".includes(letter)) { skip("unknown SPICE prefix " + letter); return; }
        const name = elName(letter);
        let order = null;
        const pinSpec = get("pins");
        if (pinSpec) {
          const kicadPairs = vendor()?.parseKicadSimPins?.(pinSpec);
          if (kicadPairs) {
            const entries = Object.entries(kicadPairs);
            const byIdx = (idx, pick) => entries.every(e => /^\d+$/.test(e[idx])) ? [...entries].sort((a, b) => Number(a[idx]) - Number(b[idx])).map(e => byWord(String(e[pick]).toUpperCase())) : null;
            order = byIdx(0, 1) || entries.map(([, v]) => byWord(String(v).toUpperCase()));
            if (order.some(p => !p)) order = byIdx(1, 0) || order;
          } else order = pinSpec.trim().split(/[\s,]+/).map(w => byWord(w.toUpperCase()));
          if (!order || order.some(p => !p)) { warnings.push(ref + ": Spice.Pins \"" + pinSpec + "\" names a pin the part does not have."); order = null; }
        }
        const text = model ? model.trim() : "";
        if (text.includes("%")) {
          const nodes = (order || pins).map(p => node(p.net));
          const line = text.replace(/%\{([^}]+)\}/g, (_, w) => { const p = byName(w.toUpperCase()); if (!p) throw Error(ref + ": the Spice template names pin " + w + " which the part does not have."); return node(p.net); })
            .replace(/%ref\b/gi, name).replace(/%value\b/gi, value).replace(/%nodes\b/gi, nodes.join(" "))
            .replace(/%(\d+)/g, (_, d) => { const p = byWord(d); if (!p) throw Error(ref + ": the Spice template names pin " + d + " which the part does not have."); return node(p.net); });
          noteUse(line.split(/\s+/).slice(1));
          emit(line, null, {model: "Spice line template (user)", pins: pins.length + "/" + pins.length, source: "parameters"});
          return;
        }
        const roles = (k, need) => order || rolePins(k, need);
        let nodes, tail, rung = "Primitive", label = null;
        if ("RCL".includes(letter)) {
          if (pins.length !== 2 && !order) { skip("a " + letter + " needs 2 pins (has " + pins.length + ")"); return; }
          const v = cleanValue(text || value, letter);
          if (!v) { skip("value \"" + (text || value) + "\" is not a number"); return; }
          nodes = (order || pins).slice(0, 2); tail = v; label = PASSIVE_LABEL[letter] + v;
        } else if (letter === "V" || letter === "I") {
          nodes = roles(letter, 2) || pins.slice(0, 2);
          tail = text || sourceText(get, value);
          if (!tail) { skip("no source value (set DC, AC, PULSE, SIN or PWL)"); return; }
          label = (letter === "V" ? "voltage" : "current") + " source";
        } else if ("DQM".includes(letter)) {
          const need = letter === "D" ? 2 : 3;
          nodes = padBulk(letter, roles(letter, need));
          if (!nodes) { skip(WHICH_PIN); return; }
          const types = {D: ["D"], Q: ["NPN", "PNP"], M: ["NMOS", "PMOS", "VDMOS"]}[letter];
          tail = pickModel(text || value, fallbackModel(letter, alpha, {...c, value: value + " " + text}, def, params), types, ref);
          if (!tail) { skip(unknownKind(letter)); return; }
        } else if (letter === "X") {
          const sub = (text || value).trim().split(/\s+/)[0], up = sub.toUpperCase(), ports = userSubckts.get(up) || SUBCKTS[up]?.ports;
          if (!ports) { skip("no .subckt " + (sub || "(empty)") + (text ? " (add Spice.Lib text)" : " (add a Spice parameter or use a generic model)")); return; }
          if (order && userSubckts.has(up)) {
            const dup = dupPin(order);
            if (dup) { skip("Spice.Pins repeats pin " + dup.number + ". Use a different symbol pin for each model port."); return; }
          }
          nodes = order || subcktFallback(up, ports);
          if (nodes?.length !== ports.length) nodes = null;
          if (!userSubckts.has(up)) used.add("SUB:" + up);
          tail = text || sub;
          [rung, label] = userSubckts.has(up) ? ["Vendor", "subcircuit " + sub + " (user model text)"] : ["Generic", "OPAMP (Generic, Waffle approximation: 100 dB, 1 MHz, no rails)"];
        } else { nodes = order || pins; tail = text; label = "controlled source"; }
        if (!nodes || nodes.some(p => !p)) { skip(WHICH_PIN); return; }
        if ("DQM".includes(letter)) {
          const m = tail.split(/\s+/)[0].toUpperCase();
          [rung, label] = userModels.has(m) ? ["Vendor", m + " (user model text)"] : ["Generic", m + " (" + MODEL_INFO[m].label + ")"];
        }
        emit(name + " " + nodes.map(p => node(p.net)).join(" ") + " " + tail, rung,
          {model: label || tail, pins: nodes.length + "/" + pins.length, source: hasModelParams(own) ? "part parameters" : hasModelParams(base) ? "component parameters" : "designator " + alpha});
      }
    }
    function noteUse(tokens) { for (const t of tokens) { const u = String(t).toUpperCase(); if (MODELS[u] && !userModels.has(u)) used.add("MOD:" + u); if (SUBCKTS[u] && !userSubckts.has(u)) used.add("SUB:" + u); } }
    function pickModel(text, fallback, types, ref) {
      const [first = "", ...rest] = String(text || "").trim().split(/\s+/), tail = rest.length ? " " + rest.join(" ") : "";
      if (first && knownModel(first)) {
        const t = modelType(first);
        if (t && !types.includes(t)) warnings.push(ref + ": model " + first + " is a " + t + "; using it anyway.");
        if (!userModels.has(first.toUpperCase())) used.add("MOD:" + first.toUpperCase());
        return first + tail;
      }
      if (!fallback) return "";
      if (first && !/^\d/.test(first)) warnings.push(ref + ": no model " + first + "; using the generic " + fallback + " model.");
      used.add("MOD:" + fallback);
      return [fallback, ...rest.filter(w => w.includes("="))].join(" "); // (the other words describe the part)
    }
    function sourceText(get, value) {
      const parts = [], dc = get("dc"), ac = get("ac"), ph = get("acPhase"), cv = cleanValue(value.replace(/V$|A$/i, ""));
      if (dc != null && dc !== "") parts.push("DC " + (cleanValue(dc) || dc));
      else if (cv) parts.push("DC " + cv);
      if (ac != null && ac !== "") parts.push("AC " + (cleanValue(ac) || ac) + (ph ? " " + ph : ""));
      for (const w of ["pulse", "sin", "pwl", "exp"]) { const v = get(w); if (v != null && v !== "") parts.push(w.toUpperCase() + "(" + v.replace(/^\s*\(|\)\s*$/g, "") + ")"); }
      if (!parts.length && /^(DC|AC|PULSE|SIN|PWL|EXP)\b/i.test(value.trim())) parts.push(value.trim());
      return parts.join(" ");
    }

    const cov = summarise(coverage, input.variant), partTolerances = {};
    for (const {c, part, params} of info) {
      const tol = toleranceOf(params, c.value ?? part.value);
      if (tol > 0) partTolerances[safeName(String(c.ref || "")).toLowerCase()] = tol;
    }
    const lines = [
      "* " + (input.title || "Waffle design") + " (Waffle SPICE netlist)",
      "* Assembly variant: " + (input.variant || "base design"),
      "* Coverage: " + cov.simulated + " of " + cov.total + (cov.total === 1 ? " part" : " parts") + (cov.simulated === 1 ? " simulates" : " simulate") + " · " + models().RUNGS.filter(r => cov.counts[r]).map(r => r + " " + cov.counts[r]).join(" · ")
    ];
    const seenTpl = new Set();
    for (const e of elements) {
      if (e.template && !seenTpl.has(e.ref)) {
        seenTpl.add(e.ref);
        const ce = coverage.find(x => x.ref === e.ref);
        if (ce) lines.push("* " + e.ref + ": " + ce.rung + " " + ce.template + (ce.defaults ? " (" + ce.defaults + " Waffle default" + (ce.defaults === 1 ? "" : "s") + ": " + ce.defaultFields.join(", ") + ")" : "") + (ce.source === "placeholder" ? ", from placeholder" : ""));
      }
      lines.push(e.line);
    }
    for (const o of omitted) lines.push("* " + o.ref + " omitted (" + o.rung + "): " + o.reason);
    const mods = [...used].filter(u => u.startsWith("MOD:")).map(u => u.slice(4)).sort();
    const subs = [...used].filter(u => u.startsWith("SUB:")).map(u => u.slice(4)).sort();
    if (mods.length || subs.length) lines.push("* " + models().BUILTIN_NOTE);
    for (const m of mods) lines.push(".model " + m + " " + MODELS[m]);
    for (const s of subs) lines.push(SUBCKTS[s].text);
    for (const t of tplModels.values()) lines.push(t);
    for (const t of libText) lines.push(t);
    for (const dir of input.directives || []) if (typeof dir === "string" && dir.trim()) lines.push(dir.trim());
    if (input.analysis) lines.push(analysisCard(input.analysis));
    if (input.probes?.length) lines.push(".probe " + input.probes.map(p => "v(" + node(p) + ")").join(" "));
    lines.push(".end");
    if (!elements.length) warnings.push("No part has a simulation model yet.");
    return {text: lines.join("\n") + "\n", elements, omitted, warnings, nodeMap, nodeOf: net => node(net), coverage: cov, partTolerances};
  }

  function summarise(rows, variant) {
    const counts = {};
    for (const r of rows) counts[r.rung] = (counts[r.rung] || 0) + 1;
    return {variant: variant || null, total: rows.length, simulated: rows.filter(r => r.rung !== "Excluded" && r.rung !== "Missing").length,
      counts, defaults: rows.reduce((s, r) => s + (r.rung === "Generic" ? r.defaults || 0 : 0), 0), rows};
  }
  function toleranceOf(params, value) {
    const pct = (s, bound) => (bound ? /(?:^|[\s/,;])±?\s*(\d+(?:\.\d+)?|\.\d+)\s*%(?:$|[\s/,;])/ : /±?\s*(\d+(?:\.\d+)?|\.\d+)\s*%/).exec(String(s || ""));
    for (const [k, v] of Object.entries(params || {})) if (/^tol(erance)?$/i.test(String(k).trim())) { const m = pct(v); if (m) return Number(m[1]) / 100; }
    const vm = pct(value, true);
    return vm ? Number(vm[1]) / 100 : null;
  }
  function analysisCard(a) {
    if (a.type === "op") return ".op";
    if (a.type === "dc") return [".dc", a.source, a.start, a.stop, a.step].join(" ");
    if (a.type === "ac") return [".ac", a.sweep || "dec", a.points, a.fstart, a.fstop].join(" ");
    if (a.type === "tran") return [".tran", a.tstep, a.tstop, ...(a.tstart || a.tmax ? [a.tstart || 0] : []), ...(a.tmax ? [a.tmax] : [])].join(" ") + (a.uic ? " uic" : "");
    if (a.type === "noise") return [".noise", a.outNeg && a.outNeg !== "0" ? "v(" + a.outPos + "," + a.outNeg + ")" : "v(" + a.outPos + ")", a.source, a.sweep || "dec", a.points, a.fstart, a.fstop].join(" ");
    throw Error("Unknown analysis " + a.type + ".");
  }

  const SIM_KEYS = new Set(Object.values(ALIASES).flat());
  const isSimParam = k => SIM_KEYS.has(key(k));
  const api = {exportNetlist, analysisCard, cleanValue, toleranceOf, isSimParam, mergeUnits, defSpiceModel, MODELS, MODEL_INFO, SUBCKTS, GROUND};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSpiceExport = api;
})();
