"use strict";
// The product in 3D: the scene, renderer, camera and picking of view3d.js, fed with one mesh for each unique
// (child, pcb, variant) board (assembly.meshes), one matrix for each installed board (assembly.poses), and
// flat/table cables plus placed W8 loose parts (assembly.cableMeshes).
//   open(el, tab) -> {show(), hide(), close(), stats(), camera(c?), scene(), pickAt(x, y), renderNow()}
//   sections(tab, instance) -> [Element]   Fit and Position (with Seat from connection) for Properties
// Pure helpers exported for tests: pickScene, nextPickTarget, buildAssemblyParts.
globalThis.WaffleAssembly3D = (() => {
  const G = globalThis;
  const t = G.WaffleI18n.define({
    "assembly.3d.fit": "Fit",
    "assembly.3d.toolbar": "3D view",
    "assembly.3d.top": "Top",
    "assembly.3d.bottom": "Bottom",
    "assembly.3d.apart": "Apart",
    "assembly.3d.clearance": "Clearance",
    "assembly.3d.clearanceUnit": "mm",
    "assembly.3d.severity": "Clearance severity",
    "assembly.3d.sev.fatal": "Fatal",
    "assembly.3d.sev.error": "Error",
    "assembly.3d.sev.warning": "Warning",
    "assembly.3d.sev.hint": "Hint",
    "assembly.3d.sev.off": "Off",
    "assembly.3d.empty.title": "No boards have a position yet.",
    "assembly.3d.empty.text": "Place the first board at the origin to start building the 3D view.",
    "assembly.3d.placeFirst": "Place first board at origin",
    "assembly.3d.noPos": "No position",
    "assembly.3d.placeOrigin": "Place at origin",
    "assembly.3d.clearPos": "Clear position",
    "assembly.3d.noWebgl": "3D rendering needs WebGL, which is unavailable here. Export the product as STEP to inspect it in an MCAD viewer.",
    "assembly.3d.harnessesNote": "Cables are listed, not drawn.",
    "assembly.3d.clear": "Clear",
    "assembly.3d.checkNow": "Check clearance",
    "assembly.3d.fitSection": "Fit",
    "assembly.3d.posSection": "Position",
    "assembly.3d.status": "Status",
    "assembly.3d.placed": "Placed",
    "assembly.3d.on": "On",
    "assembly.3d.origin": "Origin",
    "assembly.3d.offset": "Offset",
    "assembly.3d.turn": "Turn",
    "assembly.3d.seatFrom": "Seat from connection",
    "assembly.3d.seat": "Seat",
    "assembly.3d.height": "Height",
    "assembly.3d.compression": "Compression",
    "assembly.3d.nestedReadOnly": "Inside a module (read-only)",
    "assembly.3d.decidedIn": "Decided in {name}",
    "assembly.3d.loadError": "3D view could not be built."
  });

  const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const FALLBACK_BG = [0.95, 0.96, 0.97], FALLBACK_FOCUS = [0.22, 0.52, 0.96];
  const FALLBACK_DANGER = [0.85, 0.22, 0.22], FALLBACK_WARN = [0.88, 0.58, 0.12];
  const CORE_COLOR = [0.78, 0.71, 0.5, 1];

  function parseCssRgb(value, fallback) {
    const s = String(value || "").trim(), hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (hex) { const h = hex[1].length === 3 ? hex[1].replace(/./g, c => c + c) : hex[1]; return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255); }
    const rgb = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
    return rgb ? [rgb[1] / 255, rgb[2] / 255, rgb[3] / 255] : fallback;
  }
  function cssRgb(el, name, fallback) {
    try { return parseCssRgb(globalThis.getComputedStyle?.(el)?.getPropertyValue(name), fallback); }
    catch { return fallback; } // silent: probe. Falls back when getComputedStyle is unavailable.
  }
  const mixRgb = (a, b, k) => [a[0] * (1 - k) + b[0] * k, a[1] * (1 - k) + b[1] * k, a[2] * (1 - k) + b[2] * k];
  const productGiven = tab => {
    const project = tab.host?.project?.();
    return project && G.WaffleAssemblyJobs.given(project);
  };
  const fetchTab = (tab, name) => (tab.ensure || tab.need)(name);
  const clearanceRuleOf = tab => {
    const p = tab.host?.project?.();
    return p ? G.WaffleProjectRules.betweenBoards(p) : {gap: tab.state.gap ?? 1, severity: "warning"};
  };

  // ------------------------------------------------------------------ pure scene & picking helpers
  // Build scene parts from placed board matrices and shared per-(child, pcb, variant) mesh buffers,
  // plus cable and loose-part meshes. Shared buffers are NEVER copied per instance.
  function buildAssemblyParts(boards, matrices, meshByKey, extraParts = []) {
    const M = G.Waffle3D.math, parts = [];
    for (const board of boards) {
      const pose = matrices.get(board.instance);
      if (!pose) continue;
      const mesh = meshByKey.get(board.meshKey);
      if (!mesh?.parts?.length) continue;
      const poseArr = Float32Array.from(pose);
      for (const p of mesh.parts) {
        const world = p.matrix ? M.mul(poseArr, p.matrix) : poseArr;
        parts.push({...p, id: board.instance, matrix: world});
      }
    }
    for (const p of extraParts) {
      parts.push({...p, matrix: p.matrix instanceof Float32Array ? p.matrix : Float32Array.from(p.matrix || IDENTITY)});
    }
    return parts;
  }

  // Transform-aware picking across moved/turned/nested boards, components, cables and loose parts.
  // Reuses Waffle3D.pick for components and Waffle3D.math.rayBox/rayTri with inst.inv for non-component batches
  // (board, stiffener, strip, socket, part, enclosure). Solid objects win over translucent enclosures.
  function pickScene(scene, o, d, opts = {}) {
    if (!scene?.batches?.length) return {t: Infinity, inst: null, point: null};
    const V = G.Waffle3D, M = V.math, A = G.WaffleGeometry.affine3D;
    const visible = opts.visible || (() => true);
    const pickPass = allowEnclosure => {
      const compHit = allowEnclosure ? {t: Infinity, inst: null, point: null}
        : V.pick(scene, o, d, {visible: inst => inst.kind === "component" && visible(inst)});
      let best = compHit.inst ? compHit : {t: Infinity, inst: null, point: null};
      for (const b of scene.batches) {
        if (b.kind === "component") continue;
        const isEnc = b.kind === "enclosure";
        if (isEnc !== allowEnclosure) continue;
        for (const inst of b.instances) {
          if (!visible(inst) || !inst.inv) continue;
          if (!(M.rayBox(o, d, inst.box) < best.t)) continue;
          const lo = A.point(inst.inv, o), ld = A.direction(inst.inv, d), l = Math.hypot(ld[0], ld[1], ld[2]);
          if (!(l > 1e-12)) continue;
          const dir = [ld[0] / l, ld[1] / l, ld[2] / l], invL = 1 / l;
          const P = b.positions, I = b.indices;
          for (let i = 0; i < I.length; i += 3) {
            const hitT = M.rayTri(lo, dir, P, I[i], I[i + 1], I[i + 2]) * invL;
            if (hitT < best.t) best = {t: hitT, inst, point: null};
          }
        }
      }
      if (best.inst && !best.point) best.point = [o[0] + d[0] * best.t, o[1] + d[1] * best.t, o[2] + d[2] * best.t];
      return best;
    };
    const solid = pickPass(false);
    return solid.inst ? solid : pickPass(true);
  }

  // Nested selection progression: 1st click on a board inside a module chooses the module,
  // 2nd click advances one level deeper to the board (or inner sub-module) inside it.
  function nextPickTarget(inst, chosen) {
    if (!inst?.id) return null;
    const kind = inst.kind === "strip" || inst.kind === "mark" || inst.kind === "socket" ? "run" : inst.kind === "part" ? "part" : "instance";
    if (kind !== "instance") return {kind, id: inst.id};
    const segs = String(inst.id).split("/");
    if (segs.length === 1) return {kind: "instance", id: inst.id};
    if (chosen?.kind === "instance" && typeof chosen.id === "string") {
      if (chosen.id === inst.id) return {kind: "instance", id: inst.id};
      if (inst.id.startsWith(chosen.id + "/")) {
        const depth = chosen.id.split("/").length;
        return {kind: "instance", id: segs.slice(0, depth + 1).join("/")};
      }
    }
    return {kind: "instance", id: segs[0]};
  }

  // Resolve which scene instance IDs (board paths, cable runs, loose parts) are highlighted for tab.state.chosen.
  function highlightedIds(tab) {
    const chosen = tab.state.chosen, out = new Set();
    if (!chosen) return out;
    const model = tab.state.model, boards = tab.state.boards || [];
    const expand = id => {
      out.add(id);
      const prefix = id + "/";
      for (const b of boards) if (b.instance === id || b.instance.startsWith(prefix)) out.add(b.instance);
    };
    if (chosen.kind === "instance") {
      expand(chosen.id);
    } else if (chosen.kind === "source") {
      for (const [id, row] of model?.instances || []) if (row.source === chosen.id) expand(id);
      for (const node of tab.state.report?.tree || []) if (node.source === chosen.id) expand(node.path);
    } else if (chosen.kind === "mate") {
      const m = model?.mates?.get(chosen.id);
      if (m) { expand(m.from[0]); expand(m.to[0]); }
    } else if (chosen.kind === "run" || chosen.kind === "part") {
      out.add(chosen.id);
    } else if (chosen.kind === "cable") {
      for (const [id, r] of model?.runs || []) if (r.cable === chosen.id) out.add(id);
    }
    return out;
  }

  // Filter raw fit findings through cached WaffleChecks findings (falling back when run standalone in unit tests).
  function activeFitFindings(tab) {
    const rawList = tab.state.fit?.findings || [];
    if (!rawList.length) return [];
    const cached = tab.state.findings;
    if (cached && (cached.active?.length || cached.waived?.length)) {
      const waivedKeys = new Set((cached.waived || []).map(w => (w.violation || w)?.raw?.key).filter(Boolean));
      const activeKeys = new Set((cached.active || []).map(v => v?.raw?.key).filter(Boolean));
      if (rawList.every(f => activeKeys.has(f.key) || waivedKeys.has(f.key))) {
        return rawList.filter(f => activeKeys.has(f.key));
      }
      if (waivedKeys.size) return rawList.filter(f => !waivedKeys.has(f.key));
    }
    return rawList;
  }

  // Expand folded module findings across all module copies in f.places (1..N).
  function expandedFindingEnds(f) {
    const ends = f.ends || [], places = f.owner?.path && Array.isArray(f.places) && f.places.length ? f.places : null;
    if (!places) return ends;
    const out = [];
    for (const e of ends) {
      const inst = e?.instance;
      if (!inst) continue;
      const base = places.find(p => inst === p || inst.startsWith(p + "/")) || (inst === f.owner.path || inst.startsWith(f.owner.path + "/") ? f.owner.path : null);
      if (!base) { out.push(e); continue; }
      const suffix = inst.slice(base.length);
      for (const pl of places) out.push({...e, instance: pl + suffix, ...(e.loose && e.part ? {part: pl + suffix} : {})});
    }
    return out;
  }

  function transformFoldedPoint(pt, mFrom, mTo) {
    if (!mFrom || !mTo) return null;
    const dx = pt[0] - mFrom[12], dy = pt[1] - mFrom[13], dz = pt[2] - mFrom[14];
    const lx = mFrom[0] * dx + mFrom[1] * dy + mFrom[2] * dz, ly = mFrom[4] * dx + mFrom[5] * dy + mFrom[6] * dz, lz = mFrom[8] * dx + mFrom[9] * dy + mFrom[10] * dz;
    return [mTo[0] * lx + mTo[4] * ly + mTo[8] * lz + mTo[12], mTo[1] * lx + mTo[5] * ly + mTo[9] * lz + mTo[13], mTo[2] * lx + mTo[6] * ly + mTo[10] * lz + mTo[14]];
  }

  const pinTargetOf = (f, end) => f.mate ? {kind: "mate", id: f.mate}
    : f.run ? {kind: "run", id: f.run}
    : end?.loose ? {kind: "part", id: end.part || end.instance}
    : end?.instance ? {kind: "instance", id: end.instance}
    : null;

  // Map instance IDs -> worst clearance finding tone ("danger" | "warning"), and collect located 3D pins.
  function findingOverlaysOf(tab, matrices = null) {
    const tones = new Map(), pins = [], list = activeFitFindings(tab);
    for (const f of list) {
      const sev = String(f.severity || "").toLowerCase();
      const tone = sev === "error" || sev === "fatal" ? "danger" : sev === "warning" ? "warning" : null;
      if (!tone) continue;
      for (const e of expandedFindingEnds(f)) {
        if (!e?.instance) continue;
        if (tones.get(e.instance) !== "danger") tones.set(e.instance, tone);
      }
      if (Array.isArray(f.at) && f.at.length === 3 && f.at.every(Number.isFinite)) {
        const end0 = f.ends?.[0], places = f.owner?.path && Array.isArray(f.places) && f.places.length > 1 ? f.places : null;
        if (places && end0?.instance) {
          const base = places.find(p => end0.instance === p || end0.instance.startsWith(p + "/")) || f.owner.path;
          const suffix = end0.instance.startsWith(base) ? end0.instance.slice(base.length) : "", mBase = matrices?.get(end0.instance);
          for (const pl of places) {
            const copyInst = suffix || end0.instance === base ? pl + suffix : end0.instance;
            const at = pl === base ? f.at : transformFoldedPoint(f.at, mBase, matrices?.get(copyInst));
            if (at) pins.push({at, tone, text: f.text || f.kind, target: pinTargetOf(f, {...end0, instance: copyInst, ...(end0.loose && end0.part ? {part: copyInst} : {})})});
          }
        } else {
          pins.push({at: f.at, tone, text: f.text || f.kind, target: pinTargetOf(f, end0)});
        }
      }
    }
    return {tones, pins};
  }

  // All cables (flat, table, loose harnesses) and W8 loose parts in ONE place (editor-contract.md §7).
  async function loadCablesAndParts(tab, product, variant) {
    let parts = [];
    try {
      const res = await tab.reader.ask("assembly.cableMeshes", {product, variant}, {signal: tab.signal});
      if (Array.isArray(res?.parts)) parts = res.parts;
    } catch { parts = []; } // silent: probe. Older stand-in reader without cableMeshes falls back cleanly.
    const hasHarness = [...(tab.state.model?.mates?.values() || [])].some(m => m.harness);
    return {parts, harnessNote: hasHarness ? t("assembly.3d.harnessesNote") : ""};
  }

  // ------------------------------------------------------------------ Properties sections (Fit & Position)
  function fitSection(K, tab, instance) {
    const fit = tab.state.fit, rows = [];
    if (!fit) {
      rows.push(K.propRow(t("assembly.3d.status"), K.button(t("assembly.3d.checkNow"), {variant: "quiet", size: "sm", run: () => fetchTab(tab, "fit")})));
      return K.section(t("assembly.3d.fitSection"), {quiet: true}, ...rows);
    }
    const matchesInstance = id => typeof id === "string" && (id === instance || id.startsWith(instance + "/"));
    const hits = activeFitFindings(tab).filter(f => expandedFindingEnds(f).some(e => matchesInstance(e?.instance)) || f.places?.some(matchesInstance));
    const hasErr = hits.some(f => /^(?:error|fatal)$/i.test(f.severity || "")), hasWarn = hits.some(f => /^warning$/i.test(f.severity || ""));
    const badge = hasErr ? K.badge(String(hits.length), "danger") : hasWarn ? K.badge(String(hits.length), "warning") : K.badge(t("assembly.3d.clear"), "success");
    const badgeWrap = K.el("span"); badgeWrap.style.justifySelf = "start"; badgeWrap.append(badge);
    rows.push(K.propRow(t("assembly.3d.status"), badgeWrap));
    for (const f of hits.slice(0, 5)) rows.push(K.propRow(f.severity || t("assembly.3d.fitSection"), f.text || ""));
    const mates = tab.state.model?.mates;
    for (const m of fit.mates || []) {
      const row = mates?.get(m.mate);
      if (!row || row.from[0] !== instance && row.to[0] !== instance) continue;
      if (m.height) rows.push(K.propRow(row.name + " · " + t("assembly.3d.height"), m.height[0] === m.height[1] ? m.height[0] + " mm" : m.height[0] + "–" + m.height[1] + " mm"));
      if (m.compression > 0) rows.push(K.propRow(row.name + " · " + t("assembly.3d.compression"), m.compression + " mm"));
    }
    return K.section(t("assembly.3d.fitSection"), {quiet: true}, ...rows);
  }

  function positionSection(K, tab, instance) {
    const model = tab.state.model, readOnly = !!model?.readOnly, isNested = typeof instance === "string" && instance.includes("/");
    if (isNested) {
      const node = tab.state.report?.tree?.find(x => x.path === instance);
      const msg = node?.by?.name ? t("assembly.3d.decidedIn", {name: node.by.name}) : t("assembly.3d.nestedReadOnly");
      return K.section(t("assembly.3d.posSection"), {quiet: true}, K.propRow(t("assembly.3d.status"), msg));
    }
    const row = model?.instances?.get(instance);
    if (!row) return null;
    const pose = row.pose || null, rows = [];
    const applyPose = next => Promise.resolve(tab.edit([{op: "place", instance, pose: next}])).catch(err => {
      if (err?.name !== "AbortError") tab.host?.info?.(err?.message || String(err));
    });
    const headActions = pose
      ? [K.button(t("assembly.3d.clearPos"), {variant: "quiet", size: "sm", disabled: readOnly, run: () => applyPose(null)})]
      : [K.button(t("assembly.3d.placeOrigin"), {variant: "quiet", size: "sm", disabled: readOnly, run: () => applyPose({datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]})})];
    rows.push(K.propRow(t("assembly.3d.status"), pose ? t("assembly.3d.placed") : t("assembly.3d.noPos")));
    if (pose) {
      const onName = pose.on ? (model.instances.get(pose.on.instance)?.name || pose.on.instance) : t("assembly.3d.origin");
      rows.push(K.propRow(t("assembly.3d.on"), onName));
      const numRow = (label, vec, unit, key) => {
        const wrap = K.el("div", "asm-vec3");
        vec.forEach((v, idx) => {
          const axis = ["X", "Y", "Z"][idx];
          const f = K.field({type: "number", value: String(v ?? 0), disabled: readOnly, label: label + " " + axis});
          const inp = f.querySelector("input") || f;
          inp.dataset.key = `${key}-${axis}`;
          inp.placeholder = axis;
          inp.addEventListener("change", () => {
            const val = Number(inp.value);
            if (!Number.isFinite(val)) return;
            const next = [...vec]; next[idx] = val;
            applyPose({...pose, [key]: next});
          });
          wrap.append(f);
        });
        wrap.append(K.el("span", "ui-field-unit", unit));
        return K.propRow(label, wrap);
      };
      rows.push(numRow(t("assembly.3d.offset"), pose.at || [0, 0, 0], "mm", "at"));
      rows.push(numRow(t("assembly.3d.turn"), pose.turn || [0, 0, 0], "°", "turn"));
    }
    const directMates = [...(model.mates?.values() || [])].filter(m => !m.harness && (m.from[0] === instance || m.to[0] === instance));
    if (directMates.length) {
      let chosenMate = directMates[0].id, seatHeight = "";
      const sel = K.select(directMates.map(m => [m.id, m.name]), {value: chosenMate, disabled: readOnly, label: t("assembly.3d.seatFrom"), onChange: v => { chosenMate = v; }});
      const hField = K.field({type: "number", value: "", unit: "mm", placeholder: "0", disabled: readOnly, label: t("assembly.3d.height"), onInput: v => { seatHeight = v; }});
      const seatBtn = K.button(t("assembly.3d.seat"), {variant: "secondary", size: "sm", disabled: readOnly, run: async () => {
        try {
          const session = G.WaffleProjectSession.capture(tab.host, {revision: true});
          const product = productGiven(tab), variant = tab.state.variant?.id ?? null;
          const h = seatHeight.trim() === "" ? undefined : Number(seatHeight);
          const nextPose = await tab.reader.ask("assembly.seat", {product, variant, mate: chosenMate, instance, ...(Number.isFinite(h) && {height: h})}, {signal: tab.signal});
          if (tab.signal?.aborted || !session()) return;
          await applyPose(nextPose);
        } catch (err) {
          if (err?.name !== "AbortError") tab.host?.info?.(err?.message || String(err));
        }
      }});
      const seatBox = K.el("div", "asm-seat-row");
      seatBox.append(sel, hField, seatBtn);
      rows.push(K.propRow(t("assembly.3d.seatFrom"), seatBox));
    }
    return K.section(t("assembly.3d.posSection"), {actions: headActions, quiet: true}, ...rows);
  }

  function sections(tab, instance) {
    if (!tab || !instance) return [];
    const K = G.WaffleUIKit, fit = fitSection(K, tab, instance), pos = positionSection(K, tab, instance);
    if (!pos) return [fit];
    const cols = K.el("div", "asm-cols");
    cols.append(pos, fit);
    return [cols];
  }

  // ------------------------------------------------------------------ viewer helpers
  function createToolbar(K, tab, actions) {
    const rule = clearanceRuleOf(tab);
    let gapValue = rule.gap, sevValue = rule.severity || "warning";
    const commit = () => {
      if (tab.state.model?.readOnly || !Number.isFinite(gapValue) || gapValue < 0) return;
      tab.edit([{op: "set_clearance", gap: gapValue, severity: sevValue}]);
    };
    const gapField = K.field({type: "number", value: String(gapValue), unit: t("assembly.3d.clearanceUnit"), label: t("assembly.3d.clearance"), disabled: !!tab.state.model?.readOnly});
    gapField.classList?.add("asm-mm");
    const gapInput = gapField.querySelector("input") || gapField;
    gapInput.min = "0"; gapInput.step = "0.1";
    gapInput.addEventListener("change", () => { const v = Number(gapInput.value); if (Number.isFinite(v) && v >= 0) { gapValue = v; commit(); } });
    const sevSelect = K.select([
      ["fatal", t("assembly.3d.sev.fatal")], ["error", t("assembly.3d.sev.error")], ["warning", t("assembly.3d.sev.warning")],
      ["hint", t("assembly.3d.sev.hint")], ["off", t("assembly.3d.sev.off")]
    ], {value: sevValue, label: t("assembly.3d.severity"), disabled: !!tab.state.model?.readOnly, onChange: v => { sevValue = v; commit(); }});
    const apartCtrl = K.slider({value: 0, min: 0, max: 100, step: 2, label: t("assembly.3d.apart"), onInput: v => actions.apart?.(v / 100)});
    apartCtrl.classList?.add("asm-apart-slider");
    const statusBadge = K.el("span"); statusBadge.style.display = "flex"; statusBadge.style.gap = "6px"; statusBadge.style.alignItems = "center";
    const clearanceCtrl = K.toolbarField ? [K.toolbarField(t("assembly.3d.clearance"), gapField)] : [K.el("span", null, t("assembly.3d.clearance")), gapField];
    const apartField = K.toolbarField ? [K.toolbarField(t("assembly.3d.apart"), apartCtrl)] : [K.el("span", null, t("assembly.3d.apart")), apartCtrl];
    const bar = K.toolbar([
      K.button(t("assembly.3d.fit"), {variant: "quiet", size: "sm", run: actions.fit}),
      K.button(t("assembly.3d.top"), {variant: "quiet", size: "sm", run: actions.top}),
      K.button(t("assembly.3d.bottom"), {variant: "quiet", size: "sm", run: actions.bottom}),
      "|", ...apartField, "|", ...clearanceCtrl, sevSelect, "->", statusBadge
    ], {label: t("assembly.3d.toolbar")});
    function sync() {
      const r = clearanceRuleOf(tab), ro = !!tab.state.model?.readOnly;
      gapValue = r.gap; sevValue = r.severity || "warning";
      if (document.activeElement !== gapInput) gapInput.value = String(r.gap);
      gapInput.disabled = ro; sevSelect.value = sevValue; sevSelect.disabled = ro;
    }
    return {bar, statusBadge, sync};
  }

  function bindCanvasInput(canvas, stage, M, state) {
    let stopDrag = null, pinch = null;
    const pointers = new Map();
    const pinchMetrics = () => {
      const pts = [...pointers.values()];
      if (pts.length < 2) return null;
      const dx = pts[1].x - pts[0].x, dy = pts[1].y - pts[0].y;
      return {dist: Math.max(1, Math.hypot(dx, dy)), cx: (pts[0].x + pts[1].x) / 2, cy: (pts[0].y + pts[1].y) / 2};
    };
    canvas.addEventListener("pointerdown", down => {
      if (down.pointerType === "touch") {
        pointers.set(down.pointerId, {x: down.clientX, y: down.clientY});
        if (pointers.size === 2) { stopDrag?.(); stopDrag = null; pinch = pinchMetrics(); return; }
        if (pointers.size > 2) return;
      }
      if (down.button !== 0 && down.button !== 1 && down.button !== 2) return;
      stopDrag?.();
      const drag = {x: down.clientX, y: down.clientY, startX: down.clientX, startY: down.clientY, pan: down.shiftKey || down.button !== 0, moved: false};
      stopDrag = G.WafflePointerDrag.follow(canvas, down, {
        move(e) {
          if (pointers.size >= 2) return;
          const cam = state.cam();
          if (!cam) return;
          const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
          drag.x = e.clientX; drag.y = e.clientY;
          if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) >= 4) drag.moved = true;
          state.setCam(drag.pan ? M.pan(cam, dx, dy, stage.clientHeight || 400) : M.orbit(cam, dx, dy));
        },
        end(e) {
          stopDrag = null;
          if (e?.type === "pointerup" && !drag.moved && down.button === 0 && pointers.size <= 1) state.click(e.clientX, e.clientY);
        }
      });
    });
    canvas.addEventListener("pointermove", e => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
      if (pointers.size === 2 && pinch) {
        const next = pinchMetrics(), cam = state.cam();
        if (next && cam) {
          let c = M.zoomAt(cam, null, pinch.dist / next.dist);
          c = M.pan(c, next.cx - pinch.cx, next.cy - pinch.cy, stage.clientHeight || 400);
          state.setCam(c);
        }
        pinch = next;
      }
    });
    const endTouch = e => { pointers.delete(e.pointerId); if (pointers.size < 2) pinch = null; };
    canvas.addEventListener("pointerup", endTouch);
    canvas.addEventListener("pointercancel", endTouch);
    canvas.addEventListener("wheel", e => {
      const cam = state.cam();
      if (!cam) return;
      e.preventDefault();
      state.setCam(M.zoomAt(cam, null, Math.pow(1.0015, e.deltaY)));
    }, {passive: false});
    canvas.addEventListener("keydown", e => {
      const cam = state.cam();
      if (e.key === "Escape") { state.clear(); return; }
      if (!cam) return;
      const step = e.shiftKey ? 20 : 18;
      if (e.key === "ArrowLeft") { e.preventDefault(); state.setCam(e.shiftKey ? M.pan(cam, step, 0, stage.clientHeight || 400) : M.orbit(cam, -step, 0)); }
      else if (e.key === "ArrowRight") { e.preventDefault(); state.setCam(e.shiftKey ? M.pan(cam, -step, 0, stage.clientHeight || 400) : M.orbit(cam, step, 0)); }
      else if (e.key === "ArrowUp") { e.preventDefault(); state.setCam(e.shiftKey ? M.pan(cam, 0, step, stage.clientHeight || 400) : M.orbit(cam, 0, -step)); }
      else if (e.key === "ArrowDown") { e.preventDefault(); state.setCam(e.shiftKey ? M.pan(cam, 0, -step, stage.clientHeight || 400) : M.orbit(cam, 0, step)); }
      else if (e.key === "PageUp") { e.preventDefault(); state.setCam(M.zoomAt(cam, null, 0.85)); }
      else if (e.key === "PageDown") { e.preventDefault(); state.setCam(M.zoomAt(cam, null, 1 / 0.85)); }
      else if (e.key === "Home") { e.preventDefault(); state.fit?.(); }
    });
    canvas.addEventListener("contextmenu", e => e.preventDefault());
    return () => { stopDrag?.(); stopDrag = null; pointers.clear(); pinch = null; };
  }

  function boardEntriesOf(tab) {
    const model = tab.state.model, tree = tab.state.report?.tree || [], names = new Map(tree.map(n => [n.path, n.name]));
    const fromBoards = (tab.state.boards || []).map(b => {
      const inst = model?.instances?.get(b.instance), pcb = b.pcb ?? model?.sources?.get(inst?.source)?.pcb ?? null, vid = b.variant?.id ?? null;
      return {instance: b.instance, child: b.child, pcb, variant: vid, name: names.get(b.instance) || inst?.name || b.instance, meshKey: JSON.stringify([b.child, pcb, vid])};
    });
    if (fromBoards.length) return fromBoards;
    // Wait for pending variant report instead of falling back to base top-level instances (prevents 3D race on variant switch).
    if (tab.state.report === null && tab.state.variant) return [];
    return [...(model?.instances?.values() || [])].map(inst => {
      const src = model.sources.get(inst.source), vid = inst.variant ?? null;
      const child = src ? G.WaffleAssemblyTree.keyOf(src) : inst.source;
      return {instance: inst.id, child, pcb: src?.pcb ?? null, variant: vid, name: inst.name, meshKey: JSON.stringify([child, src?.pcb ?? null, vid])};
    });
  }

  function explodeMatrices(matrices, factor) {
    if (!(factor > 0) || !matrices?.size) return matrices;
    const pts = [...matrices.values()].map(m => [m[12], m[13], m[14]]);
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const cz = pts.reduce((s, p) => s + p[2], 0) / pts.length;
    const out = new Map();
    for (const [id, m] of matrices) {
      const copy = Float32Array.from(m);
      copy[12] += (m[12] - cx) * factor * 0.85;
      copy[13] += (m[13] - cy) * factor * 0.85;
      copy[14] += (m[14] - cz) * factor * 1.4;
      out.set(id, copy);
    }
    return out;
  }

  function applySceneColors(root, tab, scene, renderer, toolbar, harnessNote, matrices = null) {
    if (!scene) return [];
    const focus = cssRgb(root, "--focus", FALLBACK_FOCUS), danger = cssRgb(root, "--error", FALLBACK_DANGER), warn = cssRgb(root, "--warning", FALLBACK_WARN);
    const selected = highlightedIds(tab), {tones, pins} = findingOverlaysOf(tab, matrices);
    for (const b of scene.batches) {
      const isEnc = b.kind === "enclosure";
      b.translucent = isEnc;
      for (const x of b.instances) {
        let c = Array.isArray(x.color) ? x.color : [0.55, 0.55, 0.57];
        const tone = tones.get(x.id);
        if (tone === "danger") c = mixRgb(c, danger, 0.45);
        else if (tone === "warning") c = mixRgb(c, warn, 0.35);
        // Keep real solder-mask colour intact: use a crisp outline in the overlay + subtle 12% rim lift.
        if (selected.has(x.id)) c = mixRgb(c, focus, 0.12);
        x.rgba = [c[0], c[1], c[2], isEnc ? (x.opacity ?? 0.35) : 1];
      }
      if (renderer && b.gl) renderer.instances(b, b.instances);
    }
    const K = G.WaffleUIKit;
    toolbar.statusBadge.replaceChildren();
    if (harnessNote) toolbar.statusBadge.append(K.badge(harnessNote));
    if (pins.length) toolbar.statusBadge.append(K.badge(String(pins.length), pins.some(p => p.tone === "danger") ? "danger" : "warning"));
    return pins;
  }

  function renderPinLayer(K, M, tab, pinLayer, pins, vp, w, h, scene, boards) {
    pinLayer.replaceChildren();
    if (!vp) return;
    const selected = highlightedIds(tab), boardNames = new Map((boards || []).map(b => [b.instance, b.name]));
    const boxesById = new Map();
    if (scene?.batches?.length) {
      for (const b of scene.batches) {
        if (b.kind === "enclosure") continue;
        for (const x of b.instances) {
          if (!x.id || !x.box) continue;
          const prev = boxesById.get(x.id);
          if (!prev) boxesById.set(x.id, [...x.box]);
          else for (let k = 0; k < 3; k++) { prev[k] = Math.min(prev[k], x.box[k]); prev[k + 3] = Math.max(prev[k + 3], x.box[k + 3]); }
        }
      }
    }
    const placedLabels = [];
    const orderedIds = [...boxesById.keys()].sort((a, b) => Number(selected.has(b)) - Number(selected.has(a)));
    for (const id of orderedIds) {
      const box = boxesById.get(id), isSel = selected.has(id);
      if (isSel) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let ix = 0; ix < 2; ix++) for (let iy = 0; iy < 2; iy++) for (let iz = 0; iz < 2; iz++) {
          const p = M.project(vp, [box[ix ? 3 : 0], box[iy ? 4 : 1], box[iz ? 5 : 2]], w, h);
          if (!p) continue;
          if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
          if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
        }
        if (Number.isFinite(minX) && maxX > 0 && minX < w && maxY > 0 && minY < h) {
          const frame = K.el("div", "asm-3d-outline");
          frame.style.left = Math.round(Math.max(2, minX - 3)) + "px";
          frame.style.top = Math.round(Math.max(2, minY - 3)) + "px";
          frame.style.width = Math.round(Math.min(w - 4, maxX - minX + 6)) + "px";
          frame.style.height = Math.round(Math.min(h - 4, maxY - minY + 6)) + "px";
          pinLayer.append(frame);
        }
      }
      const name = boardNames.get(id);
      if (!name) continue;
      const xy = M.project(vp, [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, box[5]], w, h);
      if (!xy || xy[0] < 16 || xy[0] > w - 16 || xy[1] < 14 || xy[1] > h - 14) continue;
      const lx = Math.round(xy[0]), ly = Math.round(xy[1] - 12);
      if (!isSel && placedLabels.some(([px, py]) => Math.abs(px - lx) < 68 && Math.abs(py - ly) < 20)) continue;
      placedLabels.push([lx, ly]);
      const tag = K.el("span", "ui-overlay-label asm-3d-tag", name);
      if (isSel) tag.dataset.selected = "true";
      tag.style.left = lx + "px"; tag.style.top = ly + "px";
      pinLayer.append(tag);
    }
    for (const pin of pins || []) {
      const xy = M.project(vp, pin.at, w, h);
      if (!xy || xy[0] < 0 || xy[0] > w || xy[1] < 0 || xy[1] > h) continue;
      const btn = K.button("", {variant: "quiet", size: "sm", run: () => { if (pin.target) tab.choose(pin.target); }});
      btn.title = pin.text; btn.setAttribute("aria-label", pin.text); btn.append(K.dot(pin.tone));
      btn.style.position = "absolute"; btn.style.left = Math.round(xy[0]) + "px"; btn.style.top = Math.round(xy[1]) + "px";
      btn.style.transform = "translate(-50%, -50%)"; btn.style.pointerEvents = "auto";
      pinLayer.append(btn);
    }
  }

  function renderUnplacedPanel(K, tab, {stage, emptyBox, unplacedBox}, installed, placedIds, hasScene) {
    const unplaced = installed.filter(b => !placedIds.has(b.instance)), readOnly = !!tab.state.model?.readOnly;
    const firstTop = [...(tab.state.model?.instances?.values() || [])][0] || null;
    if (!placedIds.size && !hasScene) {
      stage.style.display = "none"; unplacedBox.style.display = "none"; emptyBox.style.display = "flex";
      const actions = firstTop ? [K.button(t("assembly.3d.placeFirst"), {variant: "primary", disabled: readOnly, run: () =>
        tab.edit([{op: "place", instance: firstTop.id, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}}])})] : [];
      emptyBox.replaceChildren(K.empty({title: t("assembly.3d.empty.title"), text: t("assembly.3d.empty.text"), centred: true, actions}));
      return;
    }
    stage.style.display = "block"; emptyBox.style.display = "none";
    if (!unplaced.length) { unplacedBox.style.display = "none"; unplacedBox.replaceChildren(); return; }
    unplacedBox.style.display = "block";
    const mates = [...(tab.state.model?.mates?.values() || [])].filter(m => !m.harness);
    const rows = unplaced.map(b => {
      const rowActs = [];
      if (!b.instance.includes("/") && !readOnly) {
        const directMate = mates.find(m => (m.from[0] === b.instance && placedIds.has(m.to[0])) || (m.to[0] === b.instance && placedIds.has(m.from[0])));
        if (directMate) {
          rowActs.push(K.button(t("assembly.3d.seat"), {variant: "quiet", size: "sm", run: async () => {
            try {
              const session = G.WaffleProjectSession.capture(tab.host, {revision: true});
              const pose = await tab.reader.ask("assembly.seat", {product: productGiven(tab), variant: tab.state.variant?.id ?? null, mate: directMate.id, instance: b.instance}, {signal: tab.signal});
              if (!tab.signal?.aborted && session()) await tab.edit([{op: "place", instance: b.instance, pose}]);
            } catch (err) { if (err?.name !== "AbortError") tab.host?.info?.(err?.message || String(err)); }
          }}));
        }
        rowActs.push(K.button(t("assembly.3d.placeOrigin"), {variant: "quiet", size: "sm",
          run: () => tab.edit([{op: "place", instance: b.instance, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}}])}));
      }
      const r = K.row({
        title: b.name || b.instance,
        selected: tab.state.chosen?.kind === "instance" && tab.state.chosen.id === b.instance,
        reveal: false,
        actions: rowActs
      });
      r.dataset.key = "unplaced:" + b.instance;
      r.addEventListener("click", ev => {
        if (ev.target?.closest?.(".ui-row-actions")) return;
        tab.choose({kind: "instance", id: b.instance});
      });
      return r;
    });
    unplacedBox.replaceChildren(K.section(t("assembly.3d.noPos"), {quiet: true}, K.list(rows, {label: t("assembly.3d.noPos")})));
  }

  // ------------------------------------------------------------------ interactive viewer
  function open(el, tab, opts = {}) {
    const V = G.Waffle3D, M = V.math, K = G.WaffleUIKit;
    const root = K.el("div", "asm-3d");
    root.style.display = "flex"; root.style.flexDirection = "column"; root.style.flex = "1 1 auto"; root.style.minHeight = "0"; root.style.position = "relative";

    let closed = false, visible = true, scene = null, cam = null, renderer = null, rafId = 0, loadSeq = 0, apartFactor = 0;
    let rawMatrices = new Map(), lastMatrices = new Map(), lastBoards = [], lastExtraParts = [], lastPins = [], lastHarnessNote = "", firstFrame = true;
    const meshCache = new Map();

    const body = K.el("div"); body.style.display = "flex"; body.style.flex = "1 1 auto"; body.style.minHeight = "0"; body.style.position = "relative";
    const stage = K.el("div"); stage.style.flex = "1 1 auto"; stage.style.position = "relative"; stage.style.minHeight = "0"; stage.style.overflow = "hidden";
    const canvas = K.el("canvas"); canvas.tabIndex = 0; canvas.style.display = "block"; canvas.style.width = "100%"; canvas.style.height = "100%";
    const pinLayer = K.el("div"); pinLayer.style.position = "absolute"; pinLayer.style.inset = "0"; pinLayer.style.pointerEvents = "none"; pinLayer.style.overflow = "hidden";
    const emptyBox = K.el("div"); emptyBox.style.display = "none"; emptyBox.style.flex = "1 1 auto"; emptyBox.style.alignItems = "center"; emptyBox.style.justifyContent = "center";
    const unplacedBox = K.el("aside", "asm-3d-unplaced"); unplacedBox.style.display = "none";
    stage.append(canvas, pinLayer); body.append(stage, emptyBox, unplacedBox);
    const panes = {stage, emptyBox, unplacedBox};

    const aspect = () => Math.max(1, stage.clientWidth || canvas.width || 640) / Math.max(1, stage.clientHeight || canvas.height || 400);
    const fitCamera = angles => { if (scene && Number.isFinite(scene.box[0])) { cam = M.cameraFor(scene.box, aspect(), angles || (cam ? {yaw: cam.yaw, pitch: cam.pitch} : M.HOME), 30); invalidate(); } };
    const setAngles = angles => { if (!cam) fitCamera(angles); else { cam = {...cam, yaw: angles.yaw, pitch: angles.pitch}; invalidate(); } };
    function rebuildDisplayScene() {
      lastMatrices = explodeMatrices(rawMatrices, apartFactor);
      const allParts = buildAssemblyParts(lastBoards, lastMatrices, meshCache, apartFactor > 0 ? [] : lastExtraParts);
      scene = allParts.length ? V.buildScene({parts: allParts}) : null;
      if (renderer) { if (scene) renderer.upload(scene); else renderer.release(); }
      if (scene) lastPins = applySceneColors(root, tab, scene, renderer, toolbar, lastHarnessNote, lastMatrices);
      invalidate();
    }
    const toolbar = createToolbar(K, tab, {
      fit: () => fitCamera(), top: () => setAngles(M.TOP), bottom: () => setAngles(M.BOTTOM),
      apart: factor => { apartFactor = factor; if (rawMatrices.size) rebuildDisplayScene(); }
    });
    if (opts.toolbarHost) opts.toolbarHost.replaceChildren(...toolbar.bar.childNodes);
    else root.append(toolbar.bar);
    root.append(body); el.append(root);

    try { renderer = V.createRenderer(canvas); } catch { renderer = null; } // silent: probe. The notice below reports WebGL unavailability.
    if (!renderer) {
      const notice = K.notice({tone: "info", text: t("assembly.3d.noWebgl"), floating: true});
      notice.style.position = "absolute"; notice.style.left = "12px"; notice.style.top = "12px"; notice.style.right = "12px";
      stage.append(notice);
    }

    function renderNow() {
      rafId = 0;
      if (closed || !visible || !scene || !cam) return;
      const w = Math.max(1, stage.clientWidth || 640), h = Math.max(1, stage.clientHeight || 400), dpr = Math.min(2, globalThis.devicePixelRatio || 1);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
      const m = M.matrices(cam, w / h, scene.sphere, M.clearanceOf(M.frame(cam).eye, scene.batches, () => true));
      renderPinLayer(K, M, tab, pinLayer, lastPins, m.vp, w, h, scene, lastBoards);
      if (!renderer) return;
      const l = [0, 1, 2].map(i => m.back[i] - 0.45 * m.right[i] + 0.55 * m.up[i]), nl = Math.hypot(...l) || 1;
      renderer.draw({w: canvas.width, h: canvas.height, bg: cssRgb(root, "--canvas-bg", FALLBACK_BG), m, shade: null,
        light: l.map(v => v / nl), hemi: [0, 0, cam.pitch < 0 ? -1 : 1], clip: null, edge: 0.32, core: CORE_COLOR,
        opaque: scene.batches.filter(b => !b.translucent), blend: scene.batches.filter(b => b.translucent)});
    }
    function invalidate() {
      if (closed || !visible || rafId) return;
      rafId = globalThis.requestAnimationFrame ? requestAnimationFrame(renderNow) : (renderNow(), 0);
    }
    async function rebuild() {
      const seq = ++loadSeq, product = productGiven(tab), variant = tab.state.variant?.id ?? null;
      toolbar.sync();
      if (!product || !tab.reader) return;
      try {
        if (typeof tab.reader.models === "function") await tab.reader.models(product, {use: "shape", variant, signal: tab.signal});
        if (closed || seq !== loadSeq) return;
        const poseRes = await tab.reader.ask("assembly.poses", {product, variant}, {signal: tab.signal});
        if (closed || seq !== loadSeq) return;
        const boards = boardEntriesOf(tab), matrices = poseRes?.matrices || new Map();
        if (!boards.length && tab.state.report === null && tab.state.variant) return;
        rawMatrices = matrices; lastMatrices = explodeMatrices(matrices, apartFactor); lastBoards = boards;
        const neededKeys = new Map();
        for (const b of boards) if (matrices.has(b.instance) && !meshCache.has(b.meshKey)) neededKeys.set(b.meshKey, b);
        for (const [key, b] of neededKeys) {
          const m = await tab.reader.ask("assembly.meshes", {product, child: b.child, pcb: b.pcb, variant: b.variant}, {signal: tab.signal});
          if (closed || seq !== loadSeq) return;
          meshCache.set(key, m);
        }
        const {parts: extraParts, harnessNote} = await loadCablesAndParts(tab, product, variant);
        if (closed || seq !== loadSeq) return;
        lastExtraParts = extraParts; lastHarnessNote = harnessNote;
        const allParts = buildAssemblyParts(boards, lastMatrices, meshCache, apartFactor > 0 ? [] : extraParts);
        scene = allParts.length ? V.buildScene({parts: allParts}) : null;
        if (renderer) { if (scene) renderer.upload(scene); else renderer.release(); }
        renderUnplacedPanel(K, tab, panes, boards, new Set(matrices.keys()), !!scene?.batches?.length);
        if (scene) {
          lastPins = applySceneColors(root, tab, scene, renderer, toolbar, lastHarnessNote, lastMatrices);
          if (firstFrame || !cam) { fitCamera(M.HOME); firstFrame = false; } else invalidate();
          if (tab.state.fit == null) fetchTab(tab, "fit");
        } else { lastPins = []; toolbar.statusBadge.replaceChildren(); }
      } catch (err) {
        if (err?.name !== "AbortError" && !closed) tab.host?.info?.(err?.message || t("assembly.3d.loadError"));
      }
    }
    function pickAt(clientX, clientY) {
      if (!scene || !cam) return null;
      const rect = canvas.getBoundingClientRect?.() || {left: 0, top: 0, width: stage.clientWidth || 640, height: stage.clientHeight || 400};
      const w = Math.max(1, rect.width), h = Math.max(1, rect.height);
      const r = M.ray(cam, w / h, (clientX - rect.left) / w * 2 - 1, 1 - (clientY - rect.top) / h * 2), hit = pickScene(scene, r.o, r.d);
      return hit.inst ? hit : null;
    }
    const stopInput = bindCanvasInput(canvas, stage, M, {
      cam: () => cam, setCam: c => { cam = c; invalidate(); },
      click: (x, y) => { const hit = pickAt(x, y); tab.choose(hit ? nextPickTarget(hit.inst, tab.state.chosen) : null); },
      clear: () => tab.choose(null), fit: () => fitCamera(), top: () => setAngles(M.TOP), bottom: () => setAngles(M.BOTTOM)
    });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => invalidate()) : null;
    ro?.observe(stage);
    const mo = typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement
      ? new MutationObserver(() => { lastPins = applySceneColors(root, tab, scene, renderer, toolbar, lastHarnessNote, lastMatrices); invalidate(); })
      : null;
    mo?.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme", "data-theme-id", "data-hc", "class"]});
    const stopTab = tab.on(changed => {
      if (changed.has("model") || changed.has("variant") || changed.has("report") || changed.has("boards") || changed.has("readAt")) {
        if (changed.has("readAt")) meshCache.clear();
        rebuild();
      } else if (changed.has("chosen") || changed.has("fit") || changed.has("gap") || changed.has("findings")) {
        toolbar.sync();
        lastPins = applySceneColors(root, tab, scene, renderer, toolbar, lastHarnessNote, lastMatrices);
        renderUnplacedPanel(K, tab, panes, lastBoards, new Set(lastMatrices.keys()), !!scene?.batches?.length);
        invalidate();
      }
    });
    const ready = rebuild();
    return Object.freeze({
      show() { visible = true; root.style.display = "flex"; invalidate(); },
      hide() { visible = false; root.style.display = "none"; if (rafId && globalThis.cancelAnimationFrame) { cancelAnimationFrame(rafId); rafId = 0; } },
      close() {
        if (closed) return;
        closed = true;
        if (rafId && globalThis.cancelAnimationFrame) { cancelAnimationFrame(rafId); rafId = 0; }
        stopInput(); stopTab?.(); ro?.disconnect(); mo?.disconnect(); renderer?.dispose?.(); renderer = null;
        scene = null; meshCache.clear(); root.remove();
      },
      ready: () => ready, rebuild, renderNow, fitCamera, pickAt, scene: () => scene,
      camera: c => { if (c) { cam = {...cam, ...c}; invalidate(); } return cam; },
      stats: () => ({batches: scene?.batches.length || 0, triangles: scene?.triangles || 0, cpuBytes: scene?.cpuBytes || 0,
        instances: scene ? scene.batches.reduce((n, b) => n + b.instances.length, 0) : 0, uniqueMeshes: meshCache.size, pins: lastPins.length})
    });
  }

  return Object.freeze({open, sections, pickScene, nextPickTarget, buildAssemblyParts});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssembly3D;
