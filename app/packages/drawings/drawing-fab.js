"use strict";
// WaffleDrawingFab: pure, DOM-free fabrication drawing data builders and renderers
// for drawing-views.js and drawing.js.
//   analyzeDrills(model, board, stack)  -> primary holes/slots, backdrills, grouped drill legend
//   drillTableData(G, options)          -> drill table with layer pairs, backdrills & slots
//   stackupLegendLayout(G, view, ctx)   -> scaled cross-section diagram + via/backdrill span bars
//   paintStackupLegend(c, view, ctx, env, helpers) -> renders graphical stackup legend
//   impedanceTableData(G, options)      -> controlled-impedance profile table
globalThis.WaffleDrawingFab = (() => {
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const r3 = v => Math.round(v * 1e3) / 1e3 + 0;
  const r2 = v => Math.round(v * 1e2) / 1e2 + 0;
  const OZ = 0.035;
  const MIL = 1 / 0.0254;
  const COPPER = new Set(["Signal", "Plane"]);
  const DIELECTRIC = new Set(["Dielectric", "Core", "Prepreg"]);
  const MASK = new Set(["Solder Mask", "Coverlay"]);
  const TAU = Math.PI * 2;

  const trimNum = (v, d = 3) => fin(v) ? v.toFixed(d).replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "") : "";
  const fmtOz = t => {
    if (!(t > 0)) return "";
    const S = globalThis.WaffleStackup;
    const oz = S?.weight ? S.weight(t) : t / OZ;
    if (Math.abs(oz - Math.round(oz * 4) / 4) < 0.04) return trimNum(Math.round(oz * 4) / 4, 2) + " oz";
    return trimNum(oz, 2) + " oz";
  };
  const normAngle180 = deg => {
    if (!fin(deg)) return 0;
    let a = ((deg % 180) + 180) % 180;
    if (Math.abs(a - 180) < 0.05 || Math.abs(a) < 0.05) a = 0;
    return Math.round(a * 10) / 10 + 0;
  };
  const layerNum = idx => "L" + (idx + 1);
  const spanLabelOf = (span, reverse = false) => {
    if (!Array.isArray(span) || span.length !== 2) return "Through";
    return reverse ? layerNum(span[1]) + "-" + layerNum(span[0]) : layerNum(span[0]) + "-" + layerNum(span[1]);
  };

  // Compute physical Z positions (top = 0, mm) for copper layers from a stackup.
  // Delegates to WaffleViaStack.physical / WaffleStackup.layerDepths when loaded.
  function copperDepths(stack) {
    const out = new Map();
    const layers = stack?.layers || [];
    if (!layers.length) return {map: out, total: 0, keys: []};
    const VS = globalThis.WaffleViaStack;
    if (VS?.physical) {
      const P = VS.physical(stack);
      let cu = 0;
      for (const [key, l] of P.copper.entries()) {
        out.set(key, {key, index: cu++, name: l.name || key, z: r4(l.z), t: r4(l.t), end: r4(l.z + l.t)});
      }
      return {map: out, total: r4(P.total), keys: P.keys.slice()};
    }
    const S = globalThis.WaffleStackup;
    if (S?.layerDepths) {
      const ds = S.layerDepths(stack);
      const cuLayers = layers.filter(l => COPPER.has(l.type));
      const n = cuLayers.length;
      const keyAt = i => i === 0 ? "Top" : i === n - 1 ? "Bottom" : "Inner " + i;
      let cu = 0;
      for (const {row, z, end} of ds) {
        if (COPPER.has(row.type)) {
          const key = row.key || (S.keyAt ? S.keyAt(cu, n) : keyAt(cu));
          out.set(key, {key, index: cu, name: row.name || key, z: r4(z), t: r4(row.thickness || 0), end: r4(end)});
          cu++;
        }
      }
      return {map: out, total: r4(ds.at(-1)?.end || 0), keys: [...out.keys()]};
    }
    const cuLayers = layers.filter(l => COPPER.has(l.type));
    const n = cuLayers.length;
    const keyAt = i => i === 0 ? "Top" : i === n - 1 ? "Bottom" : "Inner " + i;
    let z = 0, cu = 0;
    for (const l of layers) {
      const t = fin(l.thickness) && l.thickness > 0 ? l.thickness : 0;
      if (COPPER.has(l.type)) {
        const key = l.key || keyAt(cu);
        out.set(key, {key, index: cu, name: l.name || key, z: r4(z), t: r4(t), end: r4(z + t)});
        cu++;
      }
      z += t;
    }
    return {map: out, total: r4(z), keys: [...out.keys()]};
  }

  // Physical backdrill depth (mm) from outer copper surface to stop boundary.
  // Delegates to WaffleViaStack.backdrillStop when loaded.
  function backdrillDepth(side, stopKey, stub, depths) {
    if (!depths?.map?.size || !stopKey) return null;
    const stop = depths.map.get(stopKey);
    if (!stop) return null;
    const stubMax = fin(stub) && stub >= 0 ? stub : 0.2;
    const keys = depths.keys;
    const first = depths.map.get(keys[0]), last = depths.map.get(keys.at(-1));
    if (!first || !last) return null;
    const VS = globalThis.WaffleViaStack;
    if (VS?.backdrillStop) {
      const end = -VS.backdrillStop({side, stubMax}, [-stop.end, -stop.z]);
      const start = side === "bottom" ? last.end : first.z;
      return r3(Math.max(0, side === "bottom" ? start - end : end - start));
    }
    if (side === "bottom") {
      const end = stop.end + stubMax;
      return r3(Math.max(0, last.end - end));
    }
    const end = stop.z - stubMax;
    return r3(Math.max(0, end - first.z));
  }

  // ------------------------------------------------------------------ drill table analysis
  // Analyses model.drills into:
  //   holes          primary drilled holes & slots (preserving drawing-views.js hole contract)
  //   backdrills     backdrill operations (with span, stop layer, stub, calculated depth)
  //   drill          grouped primary hole & slot rows (symbol 0..N-1)
  //   backdrillGroups grouped backdrill rows (symbol N..M-1)
  //   stacked        count of stacked duplicate primary hits
  function analyzeDrills(model, board, stack) {
    const stackKeys = Array.isArray(model?.stack) && model.stack.length ? model.stack : ["Top", "Bottom"];
    const last = Math.max(0, stackKeys.length - 1);
    const depths = copperDepths(stack);
    const viaSpanKey = it => {
      const a = it.fromLayer ? stackKeys.indexOf(it.fromLayer) : 0;
      const b = it.toLayer ? stackKeys.indexOf(it.toLayer) : last;
      const lo = a >= 0 ? a : 0, hi = b >= 0 ? b : last;
      return Math.min(lo, hi) + "-" + Math.max(lo, hi);
    };
    const viaIds = new Map(), viaIdsBySpot = new Map();
    const spot = p => p[0].toFixed(3) + "," + p[1].toFixed(3);
    for (const it of board?.items || []) {
      if (it?.kind === "via" && fin(it.x) && fin(it.y)) {
        const sp = spot([it.x, it.y]);
        const sk = sp + "|" + viaSpanKey(it);
        if (!viaIds.has(sk)) viaIds.set(sk, String(it.id ?? ""));
        if (!viaIdsBySpot.has(sp)) viaIdsBySpot.set(sp, String(it.id ?? ""));
      }
    }
    const primaryGroups = new Map();
    const bdGroups = new Map();
    const holes = [];
    const backdrills = [];
    const seen = new Map();
    let stacked = 0;

    for (const h of model?.drills || []) {
      if (!(h?.d > 0) || !Array.isArray(h.at)) continue;
      const at = [h.at[0], h.at[1]];
      const span = Array.isArray(h.span) && h.span.length === 2 ? [Math.min(h.span[0], h.span[1]), Math.max(h.span[0], h.span[1])] : [0, last];
      // The kind is that of the span as drawn; the layers named are those its board region has (fab-outputs.js drillGroups).
      const stated = h.stated ?? span, drawn = span.join("-"), pairKey = drawn + (stated.join("-") === drawn ? "" : "@" + stated.join("-"));
      if (h.backdrill) {
        const side = h.backdrill === "bottom" ? "bottom" : "top";
        const stopKey = typeof h.stop === "string" ? h.stop : "";
        const stopIdx = stopKey ? stackKeys.indexOf(stopKey) : -1;
        const stopLabel = stopIdx >= 0 ? layerNum(stopIdx) : (stopKey || "—");
        const stub = fin(h.stub) && h.stub >= 0 ? r3(h.stub) : 0.2;
        const depth = backdrillDepth(side, stopKey, stub, depths);
        const spanLabel = spanLabelOf(stated, side === "bottom");
        const key = "BD|" + h.d.toFixed(3) + "|" + side + "|" + pairKey + "|" + stopLabel + "|" + stub.toFixed(3);
        if (!bdGroups.has(key)) {
          bdGroups.set(key, {
            key, d: h.d, plated: false, backdrill: true, side: side === "bottom" ? "Bottom" : "Top",
            span, stated, spanLabel, stop: stopKey, stopIdx, stopLabel, stub, depth, count: 0, slot: false
          });
        }
        bdGroups.get(key).count++;
        backdrills.push({at, d: h.d, span, spanLabel, side, stop: stopKey, stopLabel, stub, depth, key});
        continue;
      }

      const plated = !!h.plated;
      const through = span[0] === 0 && span[1] === last;
      const spanKind = h.laser ? "microvia" : through ? "through" : (span[0] === 0 || span[1] === last) ? "blind" : "buried";
      const spanLabel = spanLabelOf(stated);
      let slotLength = 0, slotAngle = 0, endpoints = null;
      if (Array.isArray(h.endpoints) && h.endpoints.length === 2 &&
          Array.isArray(h.endpoints[0]) && Array.isArray(h.endpoints[1])) {
        const dx = h.endpoints[1][0] - h.endpoints[0][0], dy = h.endpoints[1][1] - h.endpoints[0][1];
        const dist = Math.hypot(dx, dy);
        if (dist > 1e-4) {
          slotLength = r4(dist + h.d);
          slotAngle = normAngle180(Math.atan2(dy, dx) * 180 / Math.PI);
          endpoints = [[h.endpoints[0][0], h.endpoints[0][1]], [h.endpoints[1][0], h.endpoints[1][1]]];
        }
      } else if (fin(h.slotLength) && h.slotLength > h.d + 1e-4) {
        slotLength = r4(h.slotLength);
        slotAngle = normAngle180(h.slotAngle || 0);
        const half = (slotLength - h.d) / 2, rad = slotAngle * Math.PI / 180;
        endpoints = [[at[0] - Math.cos(rad) * half, at[1] - Math.sin(rad) * half],
          [at[0] + Math.cos(rad) * half, at[1] + Math.sin(rad) * half]];
      }
      const isSlot = slotLength > h.d + 1e-4;
      const k = isSlot
        ? (plated ? "SP" : "SN") + h.d.toFixed(3) + "x" + slotLength.toFixed(3) + "@" + slotAngle.toFixed(1) + "|" + pairKey
        : (plated ? "P" : "N") + h.d.toFixed(3) + "|" + pairKey + (h.laser ? "|uV" : "");

      const here = k + "@" + spot(at);
      if (seen.has(here)) stacked++; else seen.set(here, true);
      if (!primaryGroups.has(k)) {
        primaryGroups.set(k, {
          d: h.d, plated, count: 0, vias: 0, span, stated, spanLabel, spanKind,
          laser: !!h.laser, slot: isSlot, slotLength: isSlot ? slotLength : 0, slotAngle: isSlot ? slotAngle : 0,
          backdrill: false
        });
      }
      const g = primaryGroups.get(k);
      g.count++;
      if (h.via) g.vias++;
      holes.push({
        at, d: h.d, plated, via: !!h.via, laser: !!h.laser, span, spanLabel, spanKind,
        slot: isSlot, slotLength: isSlot ? slotLength : 0, slotAngle: isSlot ? slotAngle : 0, endpoints,
        ref: h.ref || null, pin: h.pin ?? null, key: k, net: String(h.net ?? ""),
        id: h.via && !h.ref ? (viaIds.get(spot(at) + "|" + span[0] + "-" + span[1]) || viaIdsBySpot.get(spot(at)) || null) : null
      });
    }

    const byStated = (a, b) => a.stated[0] - b.stated[0] || a.stated[1] - b.stated[1];
    const kindRank = g => g.slot ? 2 : g.spanKind === "through" ? 0 : 1;
    const drill = [...primaryGroups.entries()]
      .sort((a, b) =>
        kindRank(a[1]) - kindRank(b[1]) ||
        a[1].d - b[1].d ||
        a[1].slotLength - b[1].slotLength ||
        b[1].plated - a[1].plated ||
        a[1].span[0] - b[1].span[0] ||
        a[1].span[1] - b[1].span[1] ||
        a[1].slotAngle - b[1].slotAngle ||
        byStated(a[1], b[1])
      )
      .map(([k, g], n) => ({...g, key: k, symbol: n}));

    const sideCounts = {Top: 0, Bottom: 0};
    const backdrillGroups = [...bdGroups.values()]
      .sort((a, b) => a.d - b.d || a.span[0] - b.span[0] || a.span[1] - b.span[1] || (a.side < b.side ? -1 : a.side > b.side ? 1 : 0) || a.stub - b.stub || a.stopIdx - b.stopIdx || byStated(a, b))
      .map((g, i) => {
        const prefix = g.side === "Top" ? "T" : "B";
        const bdIndex = ++sideCounts[g.side];
        return {...g, symbol: drill.length + i, bdIndex, bdLabel: prefix + bdIndex};
      });

    const symbolOf = new Map(drill.map(g => [g.key, g.symbol]));
    for (const h of holes) h.symbol = symbolOf.get(h.key);
    const bdGroupOf = new Map(backdrillGroups.map(g => [g.key, g]));
    for (const bd of backdrills) {
      const g = bdGroupOf.get(bd.key);
      bd.symbol = g.symbol;
      bd.bdIndex = g.bdIndex;
      bd.bdLabel = g.bdLabel;
    }

    return {holes, backdrills, drill, backdrillGroups, stacked};
  }

  function holeTypeLabel(g) {
    if (g.backdrill) return "Back-drill (" + g.side + ")";
    if (g.slot) return g.plated ? "PTH Slot" : "NPTH Slot";
    if (g.laser) return "Microvia (PTH)";
    if (g.spanKind === "blind") return "Blind (PTH)";
    if (g.spanKind === "buried") return "Buried (PTH)";
    return g.plated ? "Plated" : "Non-plated";
  }

  function toleranceOf(g, opts) {
    const t = opts?.tolerances;
    if (g.backdrill) return t?.backdrill || "±0.10";
    if (g.slot) return t?.slot || "±0.10";
    return g.plated ? (t?.pth || "±0.08") : (t?.npth || "±0.05");
  }

  // Rows that read the same because of the layers the board regions have (analyzeDrills keys the pair as drawn, and the
  // one stated where that is another) are one row, with the symbols of all: symbolMeta's `also` has [symbol, meta] of the
  // others. count: the column of the counts.
  function mergeRows(out, groups, count, pairs) {
    const at = new Map(), rows = out.rows, metas = out.symbolMeta;
    out.rows = []; out.symbolMeta = [];
    rows.forEach((row, i) => {
      const g = groups[i], key = (g.spanKind || "") + "|" + String(g.key ?? i).replace(/\|(\d+-\d+)@(\d+-\d+)/, pairs ? "|$2" : "|$1"), first = at.get(key);
      if (first === undefined) { at.set(key, out.rows.length); out.rows.push(row); out.symbolMeta.push(metas[i]); return; }
      out.rows[first][count] = String(+out.rows[first][count] + +row[count]);
      (out.symbolMeta[first].also ||= []).push([row[0], metas[i]]);
    });
    return out;
  }
  function drillTableData(G, options = {}) {
    const primary = G.drill || [];
    const bds = G.backdrillGroups || [];
    const hasLayerPairs = primary.some(g => g.spanKind && g.spanKind !== "through") || (G.model?.stack?.length || 2) > 2;
    const hasSlots = primary.some(g => g.slot);
    const hasBackdrills = bds.length > 0;
    const showLayerPairs = options.layerPairs === false ? false
      : options.layerPairs === true ? true
      : options.compact !== true && (hasLayerPairs || hasBackdrills);
    const extended = showLayerPairs || hasSlots || hasBackdrills;

    const out = {
      title: "DRILL TABLE",
      symbols: true,
      symbolMeta: [],
      head: [],
      rows: [],
      foot: null,
      note: ""
    };

    if (!extended) {
      out.head = ["Symbol", "Finished ⌀ (mm)", "Count", "Plating", "Tolerance (mm)"];
      out.rows = primary.map(g => [g.symbol, g.d.toFixed(3), String(g.count), g.plated ? "Plated" : "Non-plated", toleranceOf(g, options)]);
      out.symbolMeta = primary.map(() => ({slot: false, backdrill: false}));
      out.foot = ["", "Total", String(primary.reduce((n, g) => n + g.count, 0)), "", ""];
      if (!out.rows.length) out.note = "The board has no holes.";
      return mergeRows(out, primary, 2, false);
    }

    const showDetails = hasSlots || hasBackdrills;
    out.head = ["Symbol", "Finished Size (mm)", ...(showLayerPairs ? ["Layer Pair"] : []), "Type", "Count", "Tol. (mm)", ...(showDetails ? ["Details"] : [])];
    for (const g of primary) {
      const sizeText = g.slot
        ? trimNum(g.slotLength, 2) + " × " + trimNum(g.d, 2) + " slot"
        : "⌀" + g.d.toFixed(3);
      const detail = g.slot ? "Angle " + trimNum(g.slotAngle, 1) + "°" + (g.plated ? ", PTH" : ", NPTH") : g.laser ? "Laser microvia" : "";
      out.rows.push([g.symbol, sizeText, ...(showLayerPairs ? [g.spanLabel || "L1-L2"] : []), holeTypeLabel(g), String(g.count), toleranceOf(g, options), ...(showDetails ? [detail] : [])]);
      out.symbolMeta.push({slot: !!g.slot, slotAngle: g.slotAngle || 0, backdrill: false});
    }
    for (const g of bds) {
      const depthStr = g.depth != null ? ", depth " + g.depth.toFixed(2) + " mm" : "";
      const detail = "Stop " + g.stopLabel + ", stub ≤" + g.stub.toFixed(2) + " mm" + depthStr;
      out.rows.push([g.symbol, "⌀" + g.d.toFixed(3), ...(showLayerPairs ? [g.spanLabel] : []), holeTypeLabel(g), String(g.count), toleranceOf(g, options), ...(showDetails ? [detail] : [])]);
      out.symbolMeta.push({slot: false, backdrill: true, side: g.side, label: g.bdLabel, index: g.bdIndex});
    }

    const totalHoles = primary.reduce((n, g) => n + g.count, 0);
    const totalBds = bds.reduce((n, g) => n + g.count, 0);
    const totalText = totalBds ? totalHoles + " (+" + totalBds + " BD)" : String(totalHoles);
    out.foot = ["", "Total", ...(showLayerPairs ? [""] : []), "", totalText, "", ...(showDetails ? [""] : [])];
    if (!out.rows.length) out.note = "The board has no holes.";
    return mergeRows(out, [...primary, ...bds], showLayerPairs ? 4 : 3, showLayerPairs);
  }

  // ------------------------------------------------------------------ impedance table
  const MODE_LABELS = {single: "Single-ended", diff: "Differential", cpw: "CPW", "cpw-diff": "CPW Diff"};

  function impedanceTableData(G, options = {}) {
    const out = {
      title: "CONTROLLED IMPEDANCE TABLE",
      symbols: false,
      head: ["Profile", "Mode", "Layer", "Ref. Planes", "Target (Ω)", "Width (mm)", "Spacing (mm)", "Calc. Z (Ω)", "Tol."],
      rows: [],
      foot: null,
      note: "",
      profiles: []
    };
    const S = globalThis.WaffleStackup;
    const board = G.board, defs = G.model?.defs;
    const stack = G.stack || (S && board ? S.get(board, defs) : null);
    const profiles = (S && board ? S.impedanceProfiles?.(board, defs) : null) || board?.stackup?.impedanceProfiles || [];
    if (!profiles.length) {
      out.note = "No controlled-impedance profiles defined.";
      return out;
    }

    const cuLayers = (stack?.layers || []).filter(l => COPPER.has(l.type));
    const cuCount = cuLayers.length;
    const keyInfo = new Map();
    cuLayers.forEach((l, i) => {
      const k = l.key || (i === 0 ? "Top" : i === cuCount - 1 ? "Bottom" : "Inner " + i);
      keyInfo.set(k, {num: layerNum(i), name: l.name || k, key: k, index: i});
    });
    const fmtLayer = k => {
      if (!k) return "";
      const info = keyInfo.get(k);
      return info ? info.num + " (" + info.name + ")" : k;
    };
    const fmtRef = refs => {
      if (!Array.isArray(refs)) return "—";
      const list = refs.filter(Boolean).map(k => {
        const info = keyInfo.get(k);
        return info ? info.num : k;
      });
      return list.length ? list.join(" / ") : "—";
    };

    const hasSolver = !!globalThis.WaffleImpedance;
    let warnCount = 0;
    for (const p of profiles) {
      const mode = MODE_LABELS[p.type] || p.type || "Single-ended";
      const diff = p.type === "diff" || p.type === "cpw-diff";
      const cpw = p.type === "cpw" || p.type === "cpw-diff";
      const layerKeys = Object.keys(p.layers || {}).sort((a, b) => (keyInfo.get(a)?.index ?? 999) - (keyInfo.get(b)?.index ?? 999));
      for (const key of layerKeys) {
        const entry = p.layers[key];
        if (!entry || entry.enabled === false) continue;
        let pv = null;
        if (hasSolver && S?.profileValues) {
          try { pv = S.profileValues(board, p.id, key, defs, p.stack); } catch { pv = null; }
        }
        const width = pv && fin(pv.width) ? pv.width : fin(entry.width) ? entry.width : null;
        const gap = diff ? (pv && fin(pv.gap) ? pv.gap : fin(entry.gap) ? entry.gap : null) : null;
        const ground = cpw ? (pv && fin(pv.ground) ? pv.ground : fin(entry.ground) ? entry.ground : null) : null;
        const calcZ = pv && fin(pv.z) ? pv.z : null;
        const refs = pv?.geometry?.refs || entry.reference || [];
        const within = !pv ? null : (pv.error ? false : pv.within !== false);
        if (within === false) warnCount++;
        const spacingText = diff && cpw
          ? (gap != null || ground != null
              ? (gap != null ? gap.toFixed(3) : "—") + " / " + (ground != null ? ground.toFixed(3) : "—") + " (gnd)"
              : "—")
          : diff ? (gap != null ? gap.toFixed(3) : "—")
          : cpw ? (ground != null ? ground.toFixed(3) + " (gnd)" : "—")
          : "—";
        const targetText = fin(p.target) ? trimNum(p.target, 1) : "—";
        const calcText = calcZ != null ? calcZ.toFixed(1) + (within === false ? " *" : "") : (pv?.error ? "Err" : "—");
        const tolText = fin(p.tolerance) ? "±" + trimNum(p.tolerance, 1) + "%" : "—";
        const row = [p.name || p.id || "Profile", mode, fmtLayer(key), fmtRef(refs), targetText,
          width != null ? width.toFixed(3) : "—", spacingText, calcText, tolText];
        out.rows.push(row);
        out.profiles.push({
          id: p.id, name: p.name, type: p.type, mode, layer: key, layerLabel: fmtLayer(key),
          references: refs, refLabel: fmtRef(refs), target: p.target, tolerance: p.tolerance,
          width, gap, ground, calcZ, within, error: pv?.error || null
        });
      }
    }
    if (!out.rows.length) {
      out.note = "No enabled impedance profile layers.";
    } else {
      out.foot = ["", out.rows.length + " rule" + (out.rows.length === 1 ? "" : "s"), "", "", "", "", "", "", ""];
      if (warnCount) out.note = "* " + warnCount + " rule" + (warnCount === 1 ? " is" : "s are") + " outside tolerance or unresolved.";
    }
    return out;
  }

  // ------------------------------------------------------------------ graphical stackup legend
  // A copper layer keeps its number of the whole board in the legend of a substack, as in the drill table.
  const boardNum = (G, keys, i) => { const at = G.model?.stack?.indexOf(keys[i]) ?? -1; return layerNum(at >= 0 ? at : i); };
  function collectStackupSpans(G, cuKeys) {
    const num = i => boardNum(G, cuKeys, i), n = cuKeys.length, last = Math.max(0, n - 1);
    const masterStack = Array.isArray(G.model?.stack) && G.model.stack.length ? G.model.stack : cuKeys;
    const isSubstack = masterStack.length !== cuKeys.length || masterStack.some((k, i) => k !== cuKeys[i]);
    const mapMasterIdx = idx => {
      if (!isSubstack) return idx >= 0 && idx < n ? idx : -1;
      const key = masterStack[idx];
      return key != null ? cuKeys.indexOf(key) : -1;
    };
    const spans = [];
    const seen = new Set();
    const coveredPairs = new Set();
    const add = s => {
      const k = s.kind + "|" + s.from + "|" + s.to + "|" + (s.side || "");
      if (seen.has(k)) return;
      seen.add(k);
      if (s.kind !== "backdrill") coveredPairs.add(s.from + "|" + s.to);
      spans.push(s);
    };

    // 1. Actual primary drill spans from board holes/vias first (so laser microvias are not
    //    duplicated as generic "blind" bars when WaffleStackup.drillPairs also lists them).
    for (const g of G.drill || []) {
      const [mLo, mHi] = (isSubstack ? g.stated : g.span) || [0, masterStack.length - 1];
      const a = mapMasterIdx(mLo), b = mapMasterIdx(mHi);
      if (a >= 0 && b >= 0 && a !== b) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        const kind = g.laser ? "microvia" : (!isSubstack && g.spanKind) ? g.spanKind : (lo === 0 && hi === last ? "through" : (lo === 0 || hi === last) ? "blind" : "buried");
        add({kind, from: lo, to: hi, label: num(lo) + "-" + num(hi) + (g.laser ? " uV" : ""), title: kind});
      }
    }
    // 2. Defined drill pairs from stackup (skip any span already covered by actual vias/microvias)
    const S = globalThis.WaffleStackup;
    const pairs = (S?.drillPairs && G.board ? S.drillPairs(G.board, G.model?.defs, G.stack) : null) || G.stack?.drillPairs || [];
    for (const p of pairs) {
      const a = cuKeys.indexOf(p.from), b = cuKeys.indexOf(p.to);
      if (a >= 0 && b >= 0 && a !== b) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        if (coveredPairs.has(lo + "|" + hi)) continue;
        const kind = lo === 0 && hi === last ? "through" : (lo === 0 || hi === last) ? "blind" : "buried";
        add({kind, from: lo, to: hi, label: num(lo) + "-" + num(hi), title: p.name || kind});
      }
    }
    // 3. Backdrill spans
    for (const bd of G.backdrillGroups || []) {
      const [mLo, mHi] = (isSubstack ? bd.stated : bd.span) || [0, 0];
      const a = mapMasterIdx(mLo), b = mapMasterIdx(mHi);
      if (a >= 0 && b >= 0) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        const side = bd.side === "Bottom" ? "bottom" : "top";
        const mappedStop = bd.stop ? cuKeys.indexOf(bd.stop) : (bd.stopIdx >= 0 ? mapMasterIdx(bd.stopIdx) : -1);
        if (isSubstack && mappedStop < 0) continue;
        const stopIdx = mappedStop >= 0 ? mappedStop : (side === "bottom" ? Math.max(0, lo - 1) : Math.min(last, hi + 1));
        const spanLabel = isSubstack ? side === "bottom" ? num(hi) + "-" + num(lo) : num(lo) + "-" + num(hi) : bd.spanLabel;
        const stopLabel = isSubstack ? num(stopIdx) : bd.stopLabel;
        add({
          kind: "backdrill", side, from: side === "bottom" ? last : 0, to: stopIdx,
          removed: [lo, hi], stopIdx, stub: bd.stub, depth: bd.depth,
          label: "BD " + spanLabel, title: "Back-drill stop " + stopLabel
        });
      }
    }
    // Always show at least the Through span if copper layers exist
    if (!spans.length && n >= 2) {
      add({kind: "through", from: 0, to: last, label: num(0) + "-" + num(last), title: "Through"});
    }
    const rank = s => s.kind === "through" ? 0 : s.kind === "blind" ? 1 : s.kind === "microvia" ? 2 : s.kind === "buried" ? 3 : 4;
    spans.sort((a, b) => rank(a) - rank(b) || a.from - b.from || a.to - b.to);
    return spans;
  }

  function stackupLegendLayout(G, view, helpers) {
    const k = view.scale > 0 ? view.scale : 1;
    const size = 2.2 * k, pad = 1.2 * k, textWidth = helpers.textWidth;
    const S = globalThis.WaffleStackup;
    const allSubs = S?.substacks && G.stack ? S.substacks(G.stack) : [];
    const built = view.options?.substack && G.stacks?.find(s => s.id === view.options.substack || s.name === view.options.substack);
    const wantSub = view.options?.substack
      ? allSubs.find(sub => sub.id === view.options.substack || sub.name === view.options.substack)
      : null;
    const activeLayers = wantSub?.layers || G.stack?.layers || [];
    const rawLayers = activeLayers.filter(l => l.type !== "Overlay" || view.options?.overlay);
    const totalThickness = built ? built.thickness : wantSub
      ? rawLayers.reduce((s, l) => s + (fin(l.thickness) ? l.thickness : 0), 0)
      : (G.thickness != null ? G.thickness : rawLayers.reduce((s, l) => s + (fin(l.thickness) ? l.thickness : 0), 0));
    const cuKeys = [];
    let cuIdx = 0;
    const totalCu = rawLayers.filter(l => COPPER.has(l.type)).length;
    const rows = rawLayers.map(l => {
      const isCu = COPPER.has(l.type);
      const t = fin(l.thickness) && l.thickness > 0 ? l.thickness : 0;
      let num = "", key = l.key || "";
      if (isCu) {
        key = key || (cuIdx === 0 ? "Top" : cuIdx === totalCu - 1 ? "Bottom" : "Inner " + cuIdx);
        cuKeys.push(key);
        num = boardNum(G, cuKeys, cuIdx);
        cuIdx++;
      }
      const kind = l.type === "Dielectric" ? (l.dielectric || "Core") : (l.type || "");
      const weight = isCu ? fmtOz(t) : "";
      const thickStr = t > 0 ? trimNum(t, 4) : "—";
      const milStr = t > 0 ? (t * MIL).toFixed(2) : "";
      const dkStr = fin(l.dk) ? trimNum(l.dk, 2) : "";
      // Proportional visual height clamped so copper and mask stay clearly visible
      const rawH = isCu ? Math.max(2.6, Math.min(4.2, 2.2 + t * 22))
        : DIELECTRIC.has(l.type) ? Math.max(3.6, Math.min(8.5, 2.6 + Math.sqrt(t) * 6.0))
        : MASK.has(l.type) ? 2.2 : 2.0;
      return {
        raw: l, isCu, cuIndex: isCu ? cuIdx - 1 : -1, key, num,
        name: l.name || kind, kind, material: l.material || "",
        weight, thickness: t, thickStr, milStr, dkStr,
        visualH: rawH * k
      };
    });

    const spans = view.options?.spans === false ? [] : collectStackupSpans(G, cuKeys);
    const showMil = view.options?.mil === true;
    const head = ["#", "Layer", "Type", "Material", "Weight", showMil ? "Thick (mm / mil)" : "Thick (mm)", "Dk"];
    const cellRows = rows.map(r => [
      r.num, r.name, r.kind, r.material, r.weight,
      showMil && r.milStr ? r.thickStr + " (" + r.milStr + ")" : r.thickStr,
      r.dkStr
    ]);
    const cols = head.map((h, i) => Math.max(
      textWidth(h, size * .85),
      ...cellRows.map(r => textWidth(r[i], size * .9))
    ) + pad * 2);

    // Rigid-flex substack summary when model.flex or multiple substacks exist
    const hasFlex = !!G.model?.flex || allSubs.length > 1;
    const flexSubstacks = G.stacks ? G.stacks.map(s => ({id: s.id, name: s.name, flex: s.flex, copperCount: s.copper.length, thickness: r3(s.thickness)})) : hasFlex ? allSubs.map(sub => {
      const subCu = (sub.layers || []).filter(l => COPPER.has(l.type)).length;
      const subT = (sub.layers || []).reduce((s, l) => s + (fin(l.thickness) ? l.thickness : 0), 0);
      return {id: sub.id, name: sub.name || sub.id, flex: !!sub.flex, copperCount: subCu, thickness: r3(subT)};
    }) : [];
    const flexSummary = flexSubstacks.length > 1
      ? "Rigid-Flex Regions: " + flexSubstacks.map(s => s.name + " (" + (s.flex ? "Flex" : "Rigid") + ", " + s.copperCount + "L, " + s.thickness.toFixed(3) + " mm)").join(" · ")
      : "";

    const titleH = size * 2.2;
    const headH = size * 1.9;
    const footH = size * 2.1;
    const flexFootH = flexSummary ? size * 1.7 : 0;
    const rowH = Math.max(size * 1.85, 3.6 * k);
    const maxSpanLabelW = spans.length ? Math.max(...spans.map(sp => textWidth(sp.label, size * 0.65))) : 0;
    const spanLaneW = Math.max(8.5 * k, maxSpanLabelW + 2.4 * k);
    const spanW = spans.length ? Math.max(textWidth("Via Spans", size * 0.82) + pad * 2, spans.length * spanLaneW + 3 * k) : 0;
    const diagramW = 24 * k;
    const dimColW = 14 * k; // total thickness dimension arrow + leader gap
    const tableW = cols.reduce((a, b) => a + b, 0);
    const bodyTop = titleH + headH;

    // Reserve top and bottom breathing room so via/backdrill span labels never clip the frame or headers
    const spanPadTop = spans.length ? 4.5 * k : 1.5 * k;
    const spanPadBot = spans.length ? 4.5 * k : 1.5 * k;
    const totalVisualH = rows.reduce((s, r) => s + r.visualH, 0);
    const tableBodyH = Math.max(rows.length * rowH, totalVisualH + spanPadTop + spanPadBot, rowH);
    const visualStart = bodyTop + spanPadTop + Math.max(0, (tableBodyH - spanPadTop - spanPadBot - totalVisualH) / 2);
    let vy = visualStart;
    rows.forEach((r, i) => {
      r.vy0 = vy;
      r.vy1 = vy + r.visualH;
      r.vyMid = vy + r.visualH / 2;
      r.ry0 = bodyTop + i * (tableBodyH / Math.max(1, rows.length));
      r.ry1 = bodyTop + (i + 1) * (tableBodyH / Math.max(1, rows.length));
      r.ryMid = (r.ry0 + r.ry1) / 2;
      vy += r.visualH;
    });

    const title = view.title || (wantSub ? "GRAPHICAL STACKUP LEGEND — " + wantSub.name : "GRAPHICAL STACKUP LEGEND");
    const subtitle = totalCu + "L · " + totalThickness.toFixed(3) + " mm (" + (totalThickness * MIL).toFixed(1) + " mil)" + (flexSubstacks.length > 1 ? " · Rigid-Flex" : "");
    const footLeft = "Total Finished Thickness: " + totalThickness.toFixed(3) + " mm (" + (totalThickness * MIL).toFixed(1) + " mil) ±10%";
    const footRight = totalCu + " Copper Layers · " + spans.length + " Drill Span" + (spans.length === 1 ? "" : "s");

    const leftPad = 3 * k;
    const spanX0 = leftPad;
    const diagX0 = spanX0 + spanW + (spanW ? 2 * k : 0);
    const tableX0 = diagX0 + diagramW + dimColW;
    const headerMinW = textWidth(title, size * 1.05) + textWidth(subtitle, size * 0.85) + pad * 6;
    const footerMinW = textWidth(footLeft, size * 0.88) + textWidth(footRight, size * 0.82) + pad * 6;
    const flexMinW = flexSummary ? textWidth(flexSummary, size * 0.78) + pad * 4 : 0;
    const w = Math.max(tableX0 + tableW + leftPad, headerMinW, footerMinW, flexMinW);
    const h = bodyTop + tableBodyH + footH + flexFootH + (rows.length ? 0 : rowH);

    return {
      title, subtitle, footLeft, footRight, flexSummary, flexSubstacks,
      k, size, pad, titleH, headH, footH, flexFootH, bodyTop, tableBodyH, visualStart, totalVisualH,
      spanPadTop, spanPadBot, spanLaneW, spanX0, spanW, diagX0, diagramW, dimColW, tableX0, tableW, cols, head, cellRows,
      rows, spans, copperCount: totalCu, totalThickness, w, h
    };
  }

  function hatchRect(c, x, y, w, h, step, cross, env, lw) {
    if (w <= 0 || h <= 0) return;
    c.save();
    c.beginPath(); c.rect(x, y, w, h); c.clip();
    c.lineWidth = lw(env, 0.12);
    c.beginPath();
    for (let dx = -h; dx < w + h; dx += step) {
      c.moveTo(x + dx, y + h); c.lineTo(x + dx + h, y);
      if (cross) { c.moveTo(x + dx, y); c.lineTo(x + dx + h, y + h); }
    }
    c.stroke();
    c.restore();
  }

  function paintStackupLegend(c, view, ctx, env, helpers) {
    const G = ctx.geometry(view);
    const L = ctx.memo
      ? ctx.memo(view, "sl|" + view.scale + "|" + (view.board || "") + "|" + (view.title || "") + "|" + JSON.stringify(view.options || {}), () => stackupLegendLayout(G, view, helpers))
      : stackupLegendLayout(G, view, helpers);
    const {lw, text, arrow} = helpers;
    const x0 = view.x, y0 = view.y, k = L.k, mono = env.faint === "#ffffff";

    c.save();
    c.strokeStyle = env.ink; c.fillStyle = env.ink;
    // Outer frame
    c.lineWidth = lw(env, 0.35);
    c.strokeRect(x0, y0, L.w, L.h);

    // Title bar
    text(c, env, L.title, x0 + L.pad * 1.5, y0 + L.titleH * 0.68, L.size * 1.05, {bold: true});
    text(c, env, L.subtitle, x0 + L.w - L.pad * 1.5, y0 + L.titleH * 0.68, L.size * 0.85, {align: "right", ink: env.muted || env.ink});
    c.lineWidth = lw(env, 0.25);
    c.beginPath(); c.moveTo(x0, y0 + L.titleH); c.lineTo(x0 + L.w, y0 + L.titleH); c.stroke();

    // Column headers strip
    const hy = y0 + L.titleH;
    if (L.spanW > 0) text(c, env, "Via Spans", x0 + L.spanX0 + L.spanW / 2, hy + L.headH * 0.66, L.size * 0.82, {align: "center", bold: true});
    text(c, env, "Cross-Section", x0 + L.diagX0 + L.diagramW / 2, hy + L.headH * 0.66, L.size * 0.82, {align: "center", bold: true});
    let cx = x0 + L.tableX0;
    L.head.forEach((h, i) => {
      text(c, env, h, cx + L.pad, hy + L.headH * 0.66, L.size * 0.82, {bold: true, max: L.cols[i] - L.pad * 1.5});
      cx += L.cols[i];
    });
    c.lineWidth = lw(env, 0.22);
    c.beginPath(); c.moveTo(x0, y0 + L.bodyTop); c.lineTo(x0 + L.w, y0 + L.bodyTop); c.stroke();

    if (!L.rows.length) {
      text(c, env, "No layer stack defined.", x0 + L.pad * 2, y0 + L.bodyTop + L.headH * 0.7, L.size, {ink: env.muted || env.ink});
      c.restore();
      return;
    }

    const cuRows = L.rows.filter(r => r.isCu);
    const dx = x0 + L.diagX0;

    // 1. Subtle horizontal copper guide lines from spans to cross-section
    if (L.spans.length && cuRows.length) {
      c.save();
      c.strokeStyle = mono ? env.ink : (env.faint || "#cfcfcf");
      c.lineWidth = lw(env, 0.12);
      c.setLineDash([0.8 * k, 0.8 * k]);
      c.beginPath();
      for (const r of cuRows) {
        const y = y0 + r.vyMid;
        c.moveTo(x0 + L.spanX0, y); c.lineTo(dx, y);
      }
      c.stroke();
      c.setLineDash([]);
      c.restore();

      // Draw each via / backdrill span bar, centred in its lane
      const lanesStart = x0 + L.spanX0 + Math.max(0, (L.spanW - L.spans.length * L.spanLaneW) / 2);
      L.spans.forEach((sp, i) => {
        const sx = lanesStart + (i + 0.5) * L.spanLaneW;
        const barW = 1.6 * k;
        const padW = 3.2 * k;
        if (sp.kind === "backdrill") {
          const fromCu = cuRows[sp.from], stopCu = cuRows[sp.stopIdx];
          if (!fromCu || !stopCu) return;
          const yStart = sp.side === "bottom" ? y0 + fromCu.vy1 : y0 + fromCu.vy0;
          const yStop = sp.side === "bottom" ? y0 + stopCu.vy1 + 1.1 * k : y0 + stopCu.vy0 - 1.1 * k;
          const yTop = Math.min(yStart, yStop), yBot = Math.max(yStart, yStop);
          c.save();
          c.strokeStyle = mono ? env.ink : "#c0281e";
          c.fillStyle = mono ? env.ink : "#c0281e";
          c.lineWidth = lw(env, 0.25);
          c.setLineDash([1.0 * k, 0.7 * k]);
          c.strokeRect(sx - barW * 0.65, yTop, barW * 1.3, Math.max(1.2 * k, yBot - yTop));
          c.setLineDash([]);
          // Stop line bar
          c.lineWidth = lw(env, 0.35);
          c.beginPath(); c.moveTo(sx - padW * 0.6, yStop); c.lineTo(sx + padW * 0.6, yStop); c.stroke();
          // Place bottom-backdrill labels at the bottom of the bar and top-backdrill labels at the top
          if (sp.side === "bottom") {
            text(c, env, sp.label, sx, yBot + 1.2 * k, L.size * 0.65, {align: "center", baseline: "top", bold: true, ink: mono ? env.ink : "#c0281e"});
          } else {
            text(c, env, sp.label, sx, yTop - 1.2 * k, L.size * 0.65, {align: "center", baseline: "alphabetic", bold: true, ink: mono ? env.ink : "#c0281e"});
          }
          c.restore();
        } else {
          const a = cuRows[sp.from], b = cuRows[sp.to];
          if (!a || !b) return;
          const ya = y0 + a.vyMid, yb = y0 + b.vyMid;
          c.save();
          const col = mono ? env.ink : sp.kind === "microvia" ? "#1d6fb8" : sp.kind === "through" ? "#2d3748" : "#6b46c1";
          c.strokeStyle = col; c.fillStyle = col;
          // Via barrel walls
          c.lineWidth = lw(env, 0.28);
          c.beginPath();
          c.moveTo(sx - barW / 2, ya); c.lineTo(sx - barW / 2, yb);
          c.moveTo(sx + barW / 2, ya); c.lineTo(sx + barW / 2, yb);
          c.stroke();
          // Annular pads at endpoints
          const padH = 0.85 * k;
          c.fillRect(sx - padW / 2, ya - padH / 2, padW, padH);
          c.fillRect(sx - padW / 2, yb - padH / 2, padW, padH);
          // Bottom-side blind/microvia labels sit below the bar; top/through/buried sit above
          const atBottom = sp.from > 0 && sp.to === cuRows.length - 1;
          if (atBottom) {
            text(c, env, sp.label, sx, Math.max(ya, yb) + 1.4 * k, L.size * 0.64, {align: "center", baseline: "top", bold: true, ink: col});
          } else {
            text(c, env, sp.label, sx, Math.min(ya, yb) - 1.2 * k, L.size * 0.64, {align: "center", baseline: "alphabetic", bold: true, ink: col});
          }
          c.restore();
        }
      });
    }

    // 2. Cross-section diagram bands
    for (const r of L.rows) {
      const ly = y0 + r.vy0, lh = r.visualH;
      c.save();
      if (r.isCu) {
        c.fillStyle = mono ? "#444444" : (r.kind === "Plane" ? "#b46024" : "#d4843e");
        c.fillRect(dx, ly, L.diagramW, lh);
        c.strokeStyle = env.ink; c.lineWidth = lw(env, 0.2);
        c.strokeRect(dx, ly, L.diagramW, lh);
        text(c, env, r.num + (r.weight ? " · " + r.weight : ""), dx + L.diagramW / 2, ly + lh / 2, L.size * 0.72, {align: "center", baseline: "middle", bold: true, ink: "#ffffff"});
      } else if (r.raw.type === "Coverlay") {
        // Amber polyimide coverlay, distinct from green solder mask
        c.fillStyle = mono ? "#d9d9d9" : "#d99b26";
        c.fillRect(dx, ly, L.diagramW, lh);
        c.strokeStyle = env.ink; c.lineWidth = lw(env, 0.16);
        c.strokeRect(dx, ly, L.diagramW, lh);
      } else if (r.raw.type === "Solder Mask") {
        c.fillStyle = mono ? "#e6e6e6" : "#3f8754";
        c.fillRect(dx, ly, L.diagramW, lh);
        c.strokeStyle = env.ink; c.lineWidth = lw(env, 0.16);
        c.strokeRect(dx, ly, L.diagramW, lh);
      } else if (r.raw.type === "Adhesive") {
        c.fillStyle = mono ? "#efefef" : "#ead69a";
        c.fillRect(dx, ly, L.diagramW, lh);
        c.strokeStyle = env.ink; c.lineWidth = lw(env, 0.16);
        c.strokeRect(dx, ly, L.diagramW, lh);
      } else if (r.raw.type === "Stiffener") {
        c.fillStyle = mono ? "#cccccc" : "#94a3b8";
        c.fillRect(dx, ly, L.diagramW, lh);
        c.strokeStyle = env.ink; c.lineWidth = lw(env, 0.16);
        c.strokeRect(dx, ly, L.diagramW, lh);
      } else if (DIELECTRIC.has(r.raw.type)) {
        const isCore = r.kind === "Core";
        c.fillStyle = mono ? "#ffffff" : (isCore ? "#cfd9aa" : "#e5ebd0");
        c.fillRect(dx, ly, L.diagramW, lh);
        c.strokeStyle = mono ? env.ink : "#6a7a48";
        hatchRect(c, dx, ly, L.diagramW, lh, (isCore ? 2.2 : 1.7) * k, isCore, env, lw);
        c.strokeStyle = env.ink; c.lineWidth = lw(env, 0.16);
        c.strokeRect(dx, ly, L.diagramW, lh);
      } else {
        c.fillStyle = mono ? "#f0f0f0" : "#cbd5e1";
        c.fillRect(dx, ly, L.diagramW, lh);
        c.strokeStyle = env.ink; c.lineWidth = lw(env, 0.16);
        c.strokeRect(dx, ly, L.diagramW, lh);
      }
      c.restore();
    }

    // 3. Total board thickness dimension beside the cross-section
    const topY = y0 + L.rows[0].vy0, botY = y0 + L.rows.at(-1).vy1;
    const dimX = dx + L.diagramW + 3.2 * k;
    c.save();
    c.strokeStyle = env.ink; c.fillStyle = env.ink; c.lineWidth = lw(env, 0.18);
    c.beginPath();
    c.moveTo(dx + L.diagramW + 0.6 * k, topY); c.lineTo(dimX + 1.5 * k, topY);
    c.moveTo(dx + L.diagramW + 0.6 * k, botY); c.lineTo(dimX + 1.5 * k, botY);
    c.moveTo(dimX, topY); c.lineTo(dimX, botY);
    c.stroke();
    arrow(c, [dimX, topY], [0, -1], 1.6 * k, 0.65 * k);
    arrow(c, [dimX, botY], [0, 1], 1.6 * k, 0.65 * k);
    text(c, env, L.totalThickness.toFixed(3) + " mm", dimX + 2.2 * k, (topY + botY) / 2, L.size * 0.78, {align: "center", baseline: "middle", angle: -Math.PI / 2, bold: true});
    c.restore();

    // 4. Aligned layer callout table & leader lines
    const tx0 = x0 + L.tableX0;
    const tx1 = tx0 + L.tableW;
    const colX = [tx0];
    for (const cw of L.cols) colX.push(colX.at(-1) + cw);
    const bodyBottom = y0 + L.bodyTop + L.tableBodyH;

    // Leader connectors from cross-section right edge to table left edge (subtle)
    c.save();
    c.strokeStyle = mono ? env.ink : (env.muted || "#666666");
    c.lineWidth = lw(env, 0.14);
    c.beginPath();
    for (const r of L.rows) {
      const ly = y0 + r.vyMid, ry = y0 + r.ryMid;
      c.moveTo(dx + L.diagramW + L.dimColW * 0.62, ly);
      c.lineTo(tx0, ry);
    }
    c.stroke();
    c.restore();

    // Table rows (aligned cleanly to tx0 .. tx1)
    L.rows.forEach((r, idx) => {
      const ry0 = y0 + r.ry0, ry1 = y0 + r.ry1, ryText = (ry0 + ry1) / 2;
      if (r.isCu && !mono) {
        c.save(); c.fillStyle = "#faf3eb"; c.fillRect(tx0, ry0, L.tableW, ry1 - ry0); c.restore();
      }
      const cells = L.cellRows[idx];
      cells.forEach((val, ci) => {
        const right = (ci === 5 || ci === 6) && /^[\d.]/.test(val);
        text(c, env, val, right ? colX[ci + 1] - L.pad : colX[ci] + L.pad, ryText, L.size * 0.88, {
          align: right ? "right" : "left", baseline: "middle", bold: r.isCu && ci <= 1,
          max: colX[ci + 1] - colX[ci] - L.pad * 1.5
        });
      });
      c.lineWidth = lw(env, 0.16);
      c.beginPath(); c.moveTo(tx0, ry1); c.lineTo(tx1, ry1); c.stroke();
    });

    // Vertical grid lines inside table (including left and right bounds aligned to tx0 .. tx1)
    c.lineWidth = lw(env, 0.16);
    c.beginPath();
    for (let i = 0; i < colX.length; i++) {
      c.moveTo(colX[i], hy); c.lineTo(colX[i], bodyBottom);
    }
    c.stroke();

    // Footer bar: total finished thickness
    c.lineWidth = lw(env, 0.25);
    c.beginPath(); c.moveTo(x0, bodyBottom); c.lineTo(x0 + L.w, bodyBottom); c.stroke();
    const fy = bodyBottom + L.footH * 0.64;
    text(c, env, L.footLeft, x0 + L.pad * 1.5, fy, L.size * 0.88, {bold: true});
    text(c, env, L.footRight, x0 + L.w - L.pad * 1.5, fy, L.size * 0.82, {align: "right", ink: env.muted || env.ink});

    if (L.flexSummary) {
      const f2y = bodyBottom + L.footH;
      c.lineWidth = lw(env, 0.16);
      c.beginPath(); c.moveTo(x0, f2y); c.lineTo(x0 + L.w, f2y); c.stroke();
      text(c, env, L.flexSummary, x0 + L.pad * 1.5, f2y + L.flexFootH * 0.66, L.size * 0.78, {ink: env.muted || env.ink, max: L.w - L.pad * 3});
    }

    c.restore();
  }

  return Object.freeze({
    OZ, MIL, fmtOz, trimNum, normAngle180, layerNum, spanLabelOf, copperDepths, backdrillDepth,
    analyzeDrills, holeTypeLabel, toleranceOf, drillTableData, impedanceTableData,
    collectStackupSpans, stackupLegendLayout, paintStackupLegend
  });
})();
