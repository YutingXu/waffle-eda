"use strict";
// What the Assembly tab looks like, and nothing else: draws tab.state (assembly-ui.js) and calls the tab's methods.
// Views: Overview (first), Connections (windowed table), Variants (lazy WaffleAssemblyVariantsView), Quantities, 3D.
//   mount(el, tab) -> {close()}
//   harnessText(mate) -> words for how a mate connection is made (single owner)
globalThis.WaffleAssemblyView = (() => {
  const G = globalThis, K = G.WaffleUIKit, S = G.WaffleAssembly, Rows = G.WaffleAssemblyRows;
  const Face = G.WaffleAssemblyFace, I = G.WaffleI18n;
  const t = G.WaffleI18n.define({
    "assembly.empty.title": "This product has no boards yet.",
    "assembly.empty.text": "Add boards or sub-products from other Waffle projects, then connect them.",
    "assembly.add": "Add board…",
    "assembly.add_menu": "Add…",
    "assembly.add_part": "Add loose part…",
    "assembly.publish_conn": "Publish connector…",
    "assembly.connect": "Connect…",
    "assembly.refresh": "Refresh",
    "assembly.releases": "Releases…",
    "assembly.release": "Release…",
    "assembly.products": "Products",
    "assembly.variant": "Variant",
    "assembly.base_design": "Base design",
    "assembly.tab.overview": "Overview",
    "assembly.tab.connections": "Connections",
    "assembly.tab.variants": "Variants",
    "assembly.tab.quantities": "Quantities",
    "assembly.tab.3d": "3D",
    "assembly.boards": "Boards",
    "assembly.boards_products": "Boards and products",
    "assembly.connections": "Connections",
    "assembly.loose_parts": "Loose parts",
    "assembly.folded_out": "Folded out",
    "assembly.in_place": "In place",
    "assembly.open_all": "Open all",
    "assembly.close_all": "Close all",
    "assembly.zoom_out": "Zoom out",
    "assembly.zoom_in": "Zoom in",
    "assembly.fit": "Show the whole product",
    "assembly.show_overview": "Show in Overview",
    "assembly.search_conn": "Search connections",
    "assembly.problems_hints": "Problems and hints",
    "assembly.all_joined": "Every required contact is joined.",
    "assembly.no_connections": "Nothing is connected yet.",
    "assembly.not_installed": "Not installed",
    "assembly.not_known": "Not known",
    "assembly.assumed": "Assumed",
    "assembly.waived": "Waived",
    "assembly.stale": "To review",
    "assembly.waive": "Waive…",
    "assembly.remove_waiver": "Remove waiver",
    "assembly.review_update": "Review update…",
    "assembly.locate": "Locate…",
    "assembly.contacts": "Contacts…",
    "assembly.edit": "Edit…",
    "assembly.copy_pairing": "Copy pairing to…",
    "assembly.cable_page": "Cable page…",
    "assembly.remove": "Remove",
    "assembly.open_board": "Open board",
    "assembly.readonly.title": "Read-only assembly",
    "assembly.readonly.text": "This product contains rows made by a newer Waffle. You can inspect it, but edits are disabled.",
    "assembly.show_error": "Show error",
    "assembly.next_error": "Next error",
    "assembly.release_first_btn": "{n} to release first",
    "assembly.one_product": "One product",
    "assembly.this_build": "This build",
    "assembly.change_numbers": "Change numbers…",
    "assembly.export": "Export",
    "assembly.export.step": "Product 3D (.step)…",
    "assembly.export.connections": "Connections CSV…",
    "assembly.export.step_done": "Exported {name} ({boards}).",
    "assembly.boards_order": "Boards to order",
    "assembly.cables_make": "Cables to make",
    "assembly.harnesses": "Leads and harnesses",
    "assembly.parts_buy": "Parts to buy",
    "assembly.counting": "Counting…",
    "assembly.3d.unavailable": "3D assembly preview is not available in this build.",
    "assembly.3d.empty": "No boards have positions yet. Place a board or seat a connection to inspect clearance in 3D.",
    "assembly.3d.place_first": "Place first board at origin",
    "assembly.supply.made": "Made",
    "assembly.supply.bought": "Bought",
    "assembly.supply.none": "Not supplied",
    "assembly.stays_empty": "Stays empty",
    "assembly.joint_stmt": "Joint statement…",
    "assembly.accept_wiring": "Accept wiring",
    "assembly.leave_out": "Leave out in {name}",
    "assembly.install_in": "Install in {name}",
    "assembly.remove_all": "Remove from all variants…",
    "assembly.decides": "{name} decides this.",
    "assembly.why_out": "Why {name} is not installed"
  });

  const plural = (n, one, many) => I.plural(n, one, many);
  const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, {numeric: true});
  const small = (label, opts = {}) => K.button(label, {size: "sm", variant: "quiet", ...opts});
  const metaOf = (...kids) => {
    const list = kids.filter(Boolean);
    if (!list.length) return null;
    const span = K.el("span", "ui-row-meta");
    list.forEach((k, i) => { if (i) span.append(typeof k === "string" && typeof list[i - 1] === "string" ? " · " : " "); span.append(k); });
    return span;
  };
  const revLabel = rev => !rev || rev === "working" ? "Working" : "Rev " + (rev.letter || "?");
  const timeText = ms => ms ? new Date(ms).toTimeString().slice(0, 5) : "";
  const severityTone = sev => sev === "fatal" || sev === "error" || sev === "Error" || sev === "Fatal" ? "danger" : sev === "warning" || sev === "Warning" ? "warning" : "info";
  const isErrorSev = sev => sev === "fatal" || sev === "error" || sev === "Error" || sev === "Fatal";

  /** Single owner of harness description text across lists, tables and properties. */
  function harnessText(mate) {
    if (!mate) return "";
    if (!mate.harness) return mate.pins?.length === 0 ? "Stand opposite (no pins)" : "Touching";
    const parts = mate.harness.parts || [];
    const extra = [mate.harness.length != null ? mate.harness.length + " mm" : "", parts.length ? plural(parts.length, "part") : ""].filter(Boolean).join(", ");
    return mate.harness.name + (extra ? " (" + extra + ")" : "");
  }

  function cableText(cable) {
    if (!cable) return "Cable";
    const kind = cable.kind === "ffc" ? "FFC" : cable.kind === "table" ? "Table cable" : "Ribbon";
    const len = cable.ends?.every(e => e.along !== undefined) ? Math.max(...cable.ends.map(e => e.along)) - Math.min(...cable.ends.map(e => e.along)) : null;
    return [kind, cable.ways ? plural(cable.ways, "way") : "", len != null ? len + " mm" : ""].filter(Boolean).join(", ");
  }

  // ------------------------------------------------------------------ Overview Canvas
  function readPalette(el) {
    const cs = getComputedStyle(el), get = (name, fb) => cs.getPropertyValue(name).trim() || fb;
    return {
      bg: get("--surface", ""), ink: get("--ink", ""), boardBg: get("--canvas-bg", ""), boardInk: get("--canvas-ink", get("--ink", "")),
      muted: get("--muted", ""), line: get("--line-strong", get("--line", "")),
      accent: get("--accent", ""), focus: get("--focus", get("--accent", "")),
      error: get("--error", get("--danger", "")), warning: get("--warning", ""),
      surface: get("--surface", ""), raised: get("--raised", ""), font: get("--font-ui", "sans-serif")
    };
  }

  function buildOverviewGraph(tab, uiState) {
    const {model, report, poses, findings, missing} = tab.state;
    const tree = report?.tree || [], missingSources = new Set((missing || []).map(m => m.source));
    const nodes = [], byPath = new Map(), edges = [];
    const visibleTop = tree.length ? tree : [...model.instances.values()].map(i => {
      const s = model.sources.get(i.source);
      return {path: i.id, up: null, name: i.name, depth: 0, product: s?.pcb === null, title: s?.name || i.name, source: i.source, revision: s?.revision, variant: null, installed: i.installed !== false};
    });
    const isShown = n => {
      if (!n.up) return true;
      const parts = n.path.split("/");
      for (let i = 1; i < parts.length; i++) if (!uiState.openModules.has(parts.slice(0, i).join("/"))) return false;
      return true;
    };
    const childCountOf = path => visibleTop.filter(x => x.path.startsWith(path + "/") && !x.product).length;
    for (const n of visibleTop) {
      if (!isShown(n)) continue;
      const mat = poses?.matrices?.get?.(n.path), isProd = !!n.product || model.sources.get(n.source || model.instances.get(n.path)?.source)?.pcb === null;
      const openMod = isProd && uiState.openModules.has(n.path);
      const item = {
        path: n.path, up: n.up, name: n.name, title: n.title || n.name, product: isProd, openMod,
        installed: n.installed !== false, missing: missingSources.has(n.source), rev: revLabel(n.revision),
        variant: n.variant?.name || "", childCount: isProd ? childCountOf(n.path) : 0,
        poseXY: mat ? [mat[12], -mat[13]] : null, w: isProd ? (openMod ? 160 : 124) : 112, h: isProd ? (openMod ? 96 : 64) : 64,
        x: 0, y: 0, faults: []
      };
      nodes.push(item); byPath.set(n.path, item);
    }
    const resolveVis = path => {
      if (!path) return null;
      if (byPath.has(path)) return byPath.get(path);
      const parts = String(path).split("/");
      for (let i = parts.length - 1; i >= 1; i--) { const p = parts.slice(0, i).join("/"); if (byPath.has(p)) return byPath.get(p); }
      return null;
    };
    const active = findings?.active || [];
    for (const f of active) {
      if (!isErrorSev(f.severity)) continue;
      const target = (f.places || []).map(pl => resolveVis(pl.path)).find(Boolean);
      if (target && !target.faults.some(x => x.key === f.key)) target.faults.push(f);
    }
    const rowErr = new Set(active.filter(f => isErrorSev(f.severity)).flatMap(f => (f.places || []).filter(p => !p.path).map(p => p.id)));
    const addEdge = (kind, id, name, aPath, bPath, opts) => {
      const a = resolveVis(aPath), b = resolveVis(bPath);
      if (a && b && a !== b) edges.push({kind, id, name, a, b, fault: rowErr.has(id) || opts.fault, ...opts});
    };
    for (const m of model.mates.values()) {
      const mRows = (report?.rows || []).filter(r => r.mate === m.id);
      const open = mRows.some(r => r.state === "open"), unk = mRows.some(r => r.state === "unknown");
      addEdge("mate", m.id, m.name, m.from[0], m.to[0], {style: m.harness ? "harness" : "direct", via: m.harness?.name || "", pins: m.pins.length, state: open ? "open" : unk ? "unknown" : "joined", fault: open});
    }
    for (const run of model.runs.values()) {
      const c = model.cables.get(run.cable), wires = (report?.wires || []).filter(w => w.run === run.id);
      const open = wires.some(w => w.state === "open"), unk = wires.some(w => w.state === "unknown");
      for (let i = 1; i < run.plugs.length; i++) addEdge("run", run.id, run.name, run.plugs[i - 1].on[0], run.plugs[i].on[0], {style: c?.kind || "ribbon", ways: c?.ways || 0, state: open ? "open" : unk ? "unknown" : "joined", fault: open});
    }
    layoutOverviewNodes(nodes, edges, uiState.foldedOut);
    return {nodes, byPath, edges};
  }

  function layoutOverviewNodes(nodes, edges, foldedOut) {
    if (!nodes.length) return;
    const topNodes = nodes.filter(n => !n.up);
    if (!foldedOut && topNodes.some(n => n.poseXY)) {
      let fx = 0;
      for (const n of topNodes) {
        if (n.poseXY) { n.x = n.poseXY[0] * 1.6; n.y = n.poseXY[1] * 1.6; }
        else { n.x = fx; n.y = 140; fx += n.w + 36; }
      }
    } else {
      const deg = new Map(topNodes.map(n => [n.path, 0]));
      for (const e of edges) { deg.set(e.a.path, (deg.get(e.a.path) || 0) + 1); deg.set(e.b.path, (deg.get(e.b.path) || 0) + 1); }
      const sorted = [...topNodes].sort((a, b) => (deg.get(b.path) || 0) - (deg.get(a.path) || 0) || byName(a, b));
      const cols = Math.max(1, Math.ceil(Math.sqrt(sorted.length * 1.4)));
      if (sorted.length <= 12 && sorted.length > 2 && (deg.get(sorted[0].path) || 0) >= 2) {
        const hub = sorted[0], rest = sorted.slice(1), perRow = Math.min(4, rest.length);
        hub.w = 140; hub.h = 74; hub.x = 0; hub.y = 0;
        rest.forEach((n, i) => {
          const r = Math.floor(i / perRow), c = i % perRow, rowCount = Math.min(perRow, rest.length - r * perRow);
          n.x = -((rowCount - 1) * 156) / 2 + c * 156 + (hub.w - n.w) / 2;
          n.y = (r % 2 === 0 ? 1 : -1) * (Math.floor(r / 2) + 1) * 132;
        });
      } else {
        sorted.forEach((n, i) => { n.x = (i % cols) * 184; n.y = Math.floor(i / cols) * 142; });
      }
    }
    const byParent = new Map();
    for (const n of nodes) if (n.up) { if (!byParent.has(n.up)) byParent.set(n.up, []); byParent.get(n.up).push(n); }
    for (const parent of nodes) {
      if (!parent.openMod) continue;
      const kids = byParent.get(parent.path) || [];
      if (!kids.length) continue;
      const pad = 18, head = 28, cols = Math.max(1, Math.ceil(Math.sqrt(kids.length)));
      kids.forEach((k, i) => { k.w = 104; k.h = 54; k.x = parent.x + pad + (i % cols) * 120; k.y = parent.y + head + Math.floor(i / cols) * 70; });
      parent.w = pad * 2 + cols * 104 + Math.max(0, cols - 1) * 16;
      parent.h = head + pad + Math.ceil(kids.length / cols) * 54 + Math.max(0, Math.ceil(kids.length / cols) - 1) * 16;
    }
  }

  function drawOverviewCanvas(ctx, w, h, graph, cam, pal, chosen) {
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.bg; ctx.fillRect(0, 0, w, h);
    ctx.translate(cam.tx, cam.ty); ctx.scale(cam.scale, cam.scale);
    const vl = -cam.tx / cam.scale - 200, vr = (w - cam.tx) / cam.scale + 200, vt = -cam.ty / cam.scale - 200, vb = (h - cam.ty) / cam.scale + 200;
    const inView = n => n.x + n.w >= vl && n.x <= vr && n.y + n.h >= vt && n.y <= vb;

    for (const e of graph.edges) {
      if (!inView(e.a) && !inView(e.b)) continue;
      const ax = e.a.x + e.a.w / 2, ay = e.a.y + e.a.h / 2, bx = e.b.x + e.b.w / 2, by = e.b.y + e.b.h / 2;
      const isChosen = chosen && chosen.kind === e.kind && chosen.id === e.id, isCable = e.style === "ribbon" || e.style === "ffc" || e.style === "table";
      ctx.save();
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
      ctx.strokeStyle = e.fault ? pal.error : isChosen ? pal.focus : pal.ink;
      ctx.globalAlpha = e.fault || isChosen ? 0.95 : isCable ? 0.5 : 0.65;
      ctx.lineWidth = isCable ? Math.min(12, Math.max(5, (e.ways || 8) * 0.6)) : e.pins > 40 ? 7 : isChosen ? 2.5 : 1.75;
      if (e.state === "open") ctx.setLineDash([6, 4]); else if (e.state === "unknown") ctx.setLineDash([2, 4]);
      ctx.stroke(); ctx.setLineDash([]);
      if (e.style === "ribbon") {
        const dx = bx - ax, dy = by - ay, d = Math.hypot(dx, dy) || 1, nx = -dy / d * 3, ny = dx / d * 3;
        ctx.beginPath(); ctx.moveTo(ax + nx, ay + ny); ctx.lineTo(bx + nx, by + ny);
        ctx.strokeStyle = pal.error; ctx.globalAlpha = 0.85; ctx.lineWidth = 1.6; ctx.stroke();
      }
      if (e.via && cam.scale > 0.45) {
        const mx = (ax + bx) / 2, my = (ay + by) / 2;
        ctx.globalAlpha = 1; ctx.fillStyle = pal.surface; ctx.strokeStyle = pal.line; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.roundRect(mx - 24, my - 9, 48, 18, 3); ctx.fill(); ctx.stroke();
        ctx.fillStyle = pal.ink; ctx.font = "500 10px " + pal.font; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(e.via.slice(0, 8), mx, my);
      }
      ctx.restore();
    }

    let callout = null;
    for (const n of graph.nodes) {
      if (!inView(n)) continue;
      const isChosen = chosen?.kind === "instance" && chosen.id === n.path;
      ctx.save();
      ctx.beginPath(); ctx.roundRect(n.x, n.y, n.w, n.h, 6);
      ctx.fillStyle = n.product ? pal.raised : (n.missing ? pal.surface : pal.boardBg);
      ctx.globalAlpha = !n.installed ? 0.45 : n.product && n.openMod ? 0.65 : 0.96;
      ctx.fill(); ctx.globalAlpha = 1;
      ctx.lineWidth = isChosen ? 2.5 : n.faults.length ? 2 : 1.25;
      ctx.strokeStyle = isChosen ? pal.focus : n.faults.length ? pal.error : pal.line;
      if (n.missing || !n.installed) ctx.setLineDash([4, 3]);
      ctx.stroke(); ctx.setLineDash([]);
      if (!n.product && !n.missing) {
        ctx.fillStyle = pal.surface; ctx.strokeStyle = pal.line; ctx.lineWidth = 1;
        for (const [hx, hy] of [[8, 8], [n.w - 8, 8], [8, n.h - 8], [n.w - 8, n.h - 8]]) { ctx.beginPath(); ctx.arc(n.x + hx, n.y + hy, 2.3, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
        ctx.fillStyle = pal.warning || pal.accent; ctx.globalAlpha = 0.78;
        const pads = Math.max(3, Math.min(8, Math.floor((n.w - 32) / 11)));
        for (let p = 0; p < pads; p++) ctx.fillRect(n.x + 18 + p * ((n.w - 36) / pads), n.y + n.h - 13, 6, 7);
        ctx.globalAlpha = 1;
      }
      if (cam.scale > 0.3) {
        const onDark = !n.product && !n.missing;
        ctx.fillStyle = !n.installed ? pal.muted : onDark ? pal.boardInk : pal.ink;
        ctx.font = "600 11px " + pal.font;
        ctx.textAlign = n.openMod ? "left" : "center"; ctx.textBaseline = "top";
        const tx = n.openMod ? n.x + 10 : n.x + n.w / 2, ty = n.openMod ? n.y + 7 : n.y + 13;
        ctx.fillText(n.name.slice(0, 18), tx, ty);
        ctx.fillStyle = onDark ? pal.boardInk : pal.muted;
        ctx.globalAlpha = onDark ? 0.72 : 1;
        ctx.font = "10px " + pal.font;
        const sub = !n.installed ? t("assembly.not_installed") : n.missing ? t("assembly.not_known") : n.product ? (n.openMod ? n.rev : plural(n.childCount, "board") + " · " + n.rev) : [n.rev, n.variant].filter(Boolean).join(" · ");
        ctx.fillText(sub.slice(0, 22), tx, ty + 16);
        ctx.globalAlpha = 1;
      }
      if (n.faults.length) {
        const fx = n.x + n.w - 6, fy = n.y + 6;
        ctx.beginPath(); ctx.arc(fx, fy, 9, 0, Math.PI * 2); ctx.fillStyle = pal.error; ctx.fill();
        ctx.fillStyle = pal.surface; ctx.font = "700 11px " + pal.font; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText("!", fx, fy + 0.5);
        if (!callout) callout = {x: fx + 12, y: fy - 12, text: n.faults[0].text};
      }
      ctx.restore();
    }
    if (callout && cam.scale > 0.4) {
      const label = callout.text.length > 42 ? callout.text.slice(0, 41) + "…" : callout.text;
      ctx.save(); ctx.font = "500 11px " + pal.font; const tw = ctx.measureText(label).width + 16;
      ctx.beginPath(); ctx.roundRect(callout.x, callout.y, tw, 24, 4);
      ctx.fillStyle = pal.surface; ctx.fill(); ctx.strokeStyle = pal.error; ctx.lineWidth = 1.25; ctx.stroke();
      ctx.fillStyle = pal.error; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.fillText(label, callout.x + 8, callout.y + 12);
      ctx.restore();
    }
    ctx.restore();
  }

  function createOverview(stage, tab, uiState, onToggleMod) {
    const canvas = K.el("canvas");
    canvas.tabIndex = 0; canvas.setAttribute("role", "img"); canvas.setAttribute("aria-label", "Assembly overview");
    stage.append(canvas);
    let graph = {nodes: [], byPath: new Map(), edges: []}, fitted = false, raf = 0;
    const cam = {tx: 40, ty: 40, scale: 1};

    function paintNow() {
      raf = 0;
      const r = stage.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1), pw = Math.max(1, Math.round(r.width * dpr)), ph = Math.max(1, Math.round(r.height * dpr));
      if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.save(); ctx.scale(dpr, dpr); drawOverviewCanvas(ctx, r.width, r.height, graph, cam, readPalette(stage), tab.state.chosen); ctx.restore();
    }
    const schedule = () => { if (!raf) raf = requestAnimationFrame(paintNow); };

    function fit() {
      const r = stage.getBoundingClientRect();
      if (!r.width || !r.height || !graph.nodes.length) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of graph.nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h); }
      const bw = Math.max(100, x1 - x0), bh = Math.max(80, y1 - y0);
      cam.scale = Math.max(0.15, Math.min(1.6, Math.min((r.width - 88) / bw, (r.height - 88) / bh)));
      cam.tx = (r.width - bw * cam.scale) / 2 - x0 * cam.scale; cam.ty = (r.height - bh * cam.scale) / 2 - y0 * cam.scale;
      fitted = true; schedule();
    }

    const worldPt = ev => { const r = canvas.getBoundingClientRect(); return [(ev.clientX - r.left - cam.tx) / cam.scale, (ev.clientY - r.top - cam.ty) / cam.scale]; };
    function hitAt(wx, wy) {
      for (let i = graph.nodes.length - 1; i >= 0; i--) {
        const n = graph.nodes[i]; if (wx >= n.x && wx <= n.x + n.w && wy >= n.y && wy <= n.y + n.h) return {type: "node", node: n};
      }
      for (const e of graph.edges) {
        const d = G.WaffleGeometry.pointSegmentDistance([wx, wy], [e.a.x + e.a.w / 2, e.a.y + e.a.h / 2], [e.b.x + e.b.w / 2, e.b.y + e.b.h / 2]);
        if (d <= 10 / cam.scale) return {type: "edge", edge: e};
      }
      return null;
    }

    canvas.addEventListener("pointerdown", ev => {
      if (ev.button !== 0) return;
      const sx = ev.clientX, sy = ev.clientY, stx = cam.tx, sty = cam.ty;
      let moved = false;
      G.WafflePointerDrag.follow(canvas, ev, {
        move(e) { const dx = e.clientX - sx, dy = e.clientY - sy; if (Math.hypot(dx, dy) > 4) moved = true; if (moved) { cam.tx = stx + dx; cam.ty = sty + dy; schedule(); } },
        end(e) {
          if (moved) return;
          const hit = hitAt(...worldPt(e));
          if (!hit) tab.choose(null);
          else if (hit.type === "node") tab.choose({kind: "instance", id: hit.node.path});
          else tab.choose({kind: hit.edge.kind, id: hit.edge.id});
        }
      });
    });
    canvas.addEventListener("dblclick", ev => { const hit = hitAt(...worldPt(ev)); if (hit?.type === "node" && hit.node.product) onToggleMod(hit.node.path); });
    canvas.addEventListener("wheel", ev => {
      ev.preventDefault();
      const r = canvas.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
      const next = Math.max(0.15, Math.min(3, cam.scale * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)));
      cam.tx = px - (px - cam.tx) * (next / cam.scale); cam.ty = py - (py - cam.ty) * (next / cam.scale); cam.scale = next; schedule();
    }, {passive: false});
    canvas.addEventListener("keydown", ev => {
      if (!graph.nodes.length) return;
      const curIdx = graph.nodes.findIndex(n => tab.state.chosen?.kind === "instance" && tab.state.chosen.id === n.path);
      if (ev.key === "ArrowRight" || ev.key === "ArrowDown") { ev.preventDefault(); tab.choose({kind: "instance", id: graph.nodes[(curIdx + 1) % graph.nodes.length].path}); }
      else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") { ev.preventDefault(); tab.choose({kind: "instance", id: graph.nodes[(curIdx - 1 + graph.nodes.length) % graph.nodes.length].path}); }
      else if (ev.key === "Enter" && curIdx >= 0) {
        const n = graph.nodes[curIdx];
        if (n.product) onToggleMod(n.path);
        else { const e = graph.edges.find(x => x.a === n || x.b === n); if (e) tab.choose({kind: e.kind, id: e.id}); }
      }
    });

    const ro = new ResizeObserver(() => { if (!fitted) fit(); else schedule(); });
    ro.observe(stage);
    const mo = new MutationObserver(() => schedule());
    mo.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme", "data-theme-id", "data-hc", "class"]});
    let lastNodeSig = "";
    return {
      update(refit = false) {
        graph = buildOverviewGraph(tab, uiState);
        const sig = graph.nodes.map(n => n.path + ":" + n.openMod + ":" + n.installed).join("|");
        const changed = sig !== lastNodeSig;
        lastNodeSig = sig;
        canvas.setAttribute("aria-label", `Overview: ${plural(graph.nodes.length, "board")}, ${plural(graph.edges.length, "connection")}. Arrow keys cycle boards.`);
        if (refit || !fitted || changed) fit(); else schedule();
      },
      zoom(factor) {
        const r = stage.getBoundingClientRect(), cx = r.width / 2, cy = r.height / 2, next = Math.max(0.15, Math.min(3, cam.scale * factor));
        cam.tx = cx - (cx - cam.tx) * (next / cam.scale); cam.ty = cy - (cy - cam.ty) * (next / cam.scale); cam.scale = next; schedule();
      },
      fit,
      close() { mo.disconnect(); ro.disconnect(); if (raf) cancelAnimationFrame(raf); canvas.remove(); }
    };
  }

  // ------------------------------------------------------------------ Sidebar (Boards, Connections, Loose parts)
  function paintSidebar(sideBox, tab, uiState, onToggleMod) {
    const {model, report, findings, before, variant} = tab.state, active = findings?.active || [];
    const errCount = fn => active.filter(f => isErrorSev(f.severity) && fn(f)).length;
    const errBadge = n => n ? K.count(n, {tone: "danger", label: plural(n, "error")}) : null;
    const ladderBySrc = new Map([...(before?.steps || []), ...(before?.used || [])].map(s => [s.source, s]));
    const newerBySrc = new Map((report?.findings || []).filter(f => f.kind === "child-newer").map(f => [f.meta?.source, f]));
    const tree = report?.tree || [...model.instances.values()].map(i => {
      const s = model.sources.get(i.source);
      return {path: i.id, up: null, name: i.name, depth: 0, product: s?.pcb === null, title: s?.name || i.name, source: i.source, revision: s?.revision, variant: null, installed: i.installed !== false};
    });
    const rows = [];
    const addRow = (depth, {onClick, out, fold, ...rowOpts}) => {
      const r = K.row({depth, ...rowOpts});
      if (out) r.classList.add("asm-out");
      if (fold) { const arrow = r.querySelector(".ui-disclosure"); if (arrow) arrow.addEventListener("click", e => { e.stopPropagation(); fold(); }); }
      if (onClick) r.addEventListener("click", onClick);
      rows.push(r);
    };
    const walkChildren = (parentPath, depth) => {
      for (const child of tree.filter(x => x.up === parentPath).sort(byName)) {
        const isMod = !!child.product, openMod = isMod && uiState.openModules.has(child.path);
        const nErr = errCount(f => (f.places || []).some(p => p.path === child.path || p.path.startsWith(child.path + "/")));
        addRow(depth, {
          title: child.name, icon: isMod ? "project" : "board", selected: tab.state.chosen?.kind === "instance" && tab.state.chosen.id === child.path,
          out: !child.installed, expanded: isMod && child.installed ? openMod : undefined,
          fold: isMod && child.installed ? () => onToggleMod(child.path) : undefined,
          meta: metaOf(!child.installed ? t("assembly.not_installed") : child.variant?.name, child.installed && revLabel(child.revision), errBadge(nErr)),
          onClick: () => tab.choose({kind: "instance", id: child.path})
        });
        if (openMod) walkChildren(child.path, depth + 1);
      }
    };
    const bySource = new Map();
    for (const n of tree.filter(x => !x.up)) { const k = n.source || model.instances.get(n.path)?.source || n.path; if (!bySource.has(k)) bySource.set(k, []); bySource.get(k).push(n); }
    for (const [srcId, group] of bySource) {
      const src = model.sources.get(srcId), isGroup = group.length > 1, isMod = src?.pcb === null;
      const lad = ladderBySrc.get(srcId), newer = newerBySrc.get(srcId);
      const supplyBadge = src?.supply === "bought" ? K.badge(t("assembly.supply.bought"), "info") : src?.supply === "none" ? K.badge(t("assembly.supply.none")) : null;
      const ladDot = lad && ["never", "changed", "merged", "unread"].includes(lad.state) ? K.dot("danger", {label: "Release first"}) : lad?.state === "waits" ? K.dot("warning", {label: "Waits"}) : null;
      const openGroup = !isGroup || (uiState.openGroups.get(srcId) ?? group.length <= 12);
      if (isGroup) {
        const grpErr = errCount(f => (f.places || []).some(p => group.some(g => p.path === g.path || p.path.startsWith(g.path + "/"))));
        addRow(0, {
          title: src?.name || group[0].title, icon: isMod ? "project" : "board", expanded: openGroup,
          selected: tab.state.chosen?.kind === "source" && tab.state.chosen.id === srcId,
          fold: () => { uiState.openGroups.set(srcId, !openGroup); paintSidebar(sideBox, tab, uiState, onToggleMod); },
          meta: metaOf(!openGroup && "× " + group.length, supplyBadge, revLabel(src?.revision), newer && K.badge("New rev", "info"), ladDot, !openGroup && errBadge(grpErr)),
          onClick: () => tab.choose({kind: "source", id: srcId})
        });
      }
      if (openGroup) for (const n of group.sort(byName)) {
        const openMod = n.product && uiState.openModules.has(n.path);
        const nErr = errCount(f => (f.places || []).some(p => p.path === n.path || p.path.startsWith(n.path + "/")));
        addRow(isGroup ? 1 : 0, {
          title: n.name, icon: isGroup ? undefined : (n.product ? "project" : "board"),
          selected: tab.state.chosen?.kind === "instance" && tab.state.chosen.id === n.path, out: !n.installed,
          expanded: n.product && n.installed ? openMod : undefined, fold: n.product && n.installed ? () => onToggleMod(n.path) : undefined,
          meta: metaOf(!n.installed ? t("assembly.not_installed") : (n.variant?.name && K.badge(n.variant.name, "info")), !isGroup && supplyBadge, !isGroup && n.installed && revLabel(n.revision), !isGroup && newer && K.badge("New rev", "info"), !isGroup && ladDot, errBadge(nErr)),
          onClick: () => tab.choose({kind: "instance", id: n.path})
        });
        if (openMod) walkChildren(n.path, (isGroup ? 1 : 0) + 1);
      }
    }

    const hasNested = tree.some(n => n.product || n.depth > 0);
    const sections = [K.section(hasNested ? t("assembly.boards_products") : t("assembly.boards"), {quiet: true}, K.list(rows, {role: "tree", label: t("assembly.boards")}))];
    const allConns = [
      ...[...model.mates.values()].map(m => ({kind: "mate", id: m.id, name: m.name, row: m, sub: model.instances.get(m.to[0])?.name || ""})),
      ...[...model.runs.values()].map(r => ({kind: "run", id: r.id, name: r.name, row: r, sub: model.cables.get(r.cable)?.name || ""}))
    ].sort(byName);
    if (allConns.length) {
      const capped = allConns.length > 24;
      const shown = capped ? allConns.filter(c => errCount(f => (f.places || []).some(p => p.id === c.id)) > 0 || tab.state.chosen?.id === c.id).slice(0, 24) : allConns;
      const connRows = shown.map(c => {
        const out = Rows.settled(c.row, variant?.id ?? null).installed === false;
        const r = K.row({title: c.name, icon: "link", selected: tab.state.chosen?.kind === c.kind && tab.state.chosen.id === c.id, meta: metaOf(out ? t("assembly.not_installed") : c.sub, errBadge(errCount(f => (f.places || []).some(p => p.id === c.id))))});
        if (out) r.classList.add("asm-out");
        r.addEventListener("click", () => tab.choose({kind: c.kind, id: c.id}));
        return r;
      });
      const hiddenCount = allConns.length - connRows.length;
      const connKids = [connRows.length ? K.list(connRows, {role: "list", label: t("assembly.connections")}) : null, capped ? K.statusLine(`${plural(hiddenCount, "more connection")} in the Connections view.`) : null].filter(Boolean);
      sections.push(K.section(t("assembly.connections"), {quiet: true, count: capped ? allConns.length : undefined}, ...connKids));
    }
    const allParts = [...model.parts.values()].sort(byName);
    if (allParts.length) {
      const partRows = allParts.map(p => {
        const settled = Rows.settled(p, variant?.id ?? null), someVar = !variant && p.installed === false && Object.values(p.choices || {}).some(c => c.installed), out = settled.installed === false && !someVar;
        const r = K.row({title: p.name, icon: "component", selected: tab.state.chosen?.kind === "part" && tab.state.chosen.id === p.id, meta: metaOf(someVar ? "In variants" : out ? t("assembly.not_installed") : (settled.part?.comment || settled.part?.mpn || ""))});
        if (out) r.classList.add("asm-out");
        r.addEventListener("click", () => tab.choose({kind: "part", id: p.id}));
        return r;
      });
      sections.push(K.section(t("assembly.loose_parts"), {quiet: true}, K.list(partRows, {role: "list", label: t("assembly.loose_parts")})));
    }
    const top = sideBox.scrollTop; sideBox.replaceChildren(...sections); sideBox.scrollTop = top;
  }

  // ------------------------------------------------------------------ Connections Windowed Table
  function buildConnectionRows(tab, query) {
    const {model, report, filter} = tab.state, rows = [], q = query.trim().toLowerCase();
    const match = txt => !q || String(txt).toLowerCase().includes(q), bad = st => st === "open" || st === "unknown";
    let totalPins = 0, badPins = 0;
    for (const m of [...model.mates.values()].sort(byName)) {
      const mRows = (report?.rows || []).filter(r => r.mate === m.id);
      totalPins += Math.max(1, mRows.length); badPins += mRows.filter(r => bad(r.state)).length;
      const kept = mRows.filter(r => (filter === "all" || bad(r.state)) && match([m.name, r.from?.name, r.from?.role, r.from?.net, r.to?.name, r.to?.role, r.to?.net].join(" ")));
      if ((filter === "problems" && !kept.length) || (q && !match(m.name) && !kept.length)) continue;
      rows.push({group: true, kind: "mate", id: m.id, title: m.name, sub: harnessText(m)});
      for (const r of kept) rows.push({group: false, kind: "mate", id: m.id, row: r});
    }
    for (const run of [...model.runs.values()].sort(byName)) {
      const cable = model.cables.get(run.cable), wires = (report?.wires || []).filter(w => w.run === run.id);
      totalPins += Math.max(1, wires.length); badPins += wires.filter(w => bad(w.state)).length;
      const kept = wires.filter(w => (filter === "all" || bad(w.state)) && match([run.name, cable?.name, ...w.ends.map(e => (e?.name || "") + " " + (e?.net || ""))].join(" ")));
      if ((filter === "problems" && !kept.length) || (q && !match(run.name + " " + (cable?.name || "")) && !kept.length)) continue;
      rows.push({group: true, kind: "run", id: run.id, title: run.name, sub: cableText(cable)});
      for (const w of kept) rows.push({group: false, kind: "run", id: run.id, wire: w});
    }
    return {rows, totalPins, badPins};
  }

  const stateBadge = (state, via) => state === "open" ? K.badge("Open", "danger") : state === "unknown" ? K.badge(t("assembly.not_known"), "warning") : state === "unused" ? "Not used" : via ? "Through " + via : "Joined";

  function createConnectionsView(page, tab) {
    const bar = K.el("div", "ui-toolbar"), scroller = K.el("div", "asm-scroll"), tbl = K.el("table", "ui-table asm-table asm-conn-table");
    tbl.setAttribute("aria-label", "Connections");
    const thead = K.el("thead"), hr = K.el("tr"), tbody = K.el("tbody");
    for (const label of ["Contact", "Role", "Net", "Meets", "Role", "Net", "State"]) {
      const th = K.el("th", null, label); th.setAttribute("scope", "col"); hr.append(th);
    }
    thead.append(hr); tbl.append(thead, tbody); scroller.append(tbl); page.append(bar, scroller);
    let query = "";
    const search = K.search({placeholder: t("assembly.search_conn"), label: t("assembly.search_conn"), onInput: v => { query = String(v?.target?.value ?? v ?? ""); update(); }});
    search.classList.add("asm-find");

    const paintRow = (tr, item) => {
      tr.replaceChildren(); tr.removeAttribute("aria-selected"); tr.className = "";
      if (item.group) {
        const td = K.el("td", "asm-group"); td.colSpan = 7; td.append(K.el("strong", null, item.title), K.el("span", "ui-row-meta", item.sub)); tr.append(td);
        if (tab.state.chosen?.kind === item.kind && tab.state.chosen.id === item.id && !tab.state.chosen.contact) tr.setAttribute("aria-selected", "true");
        tr.onclick = () => tab.choose({kind: item.kind, id: item.id});
        return;
      }
      if (item.kind === "mate") {
        const r = item.row, m = tab.state.model.mates.get(item.id), viaPart = r.via ? m?.harness?.parts?.find(p => p.id === r.via)?.comment : null;
        for (const c of [r.from?.name || "–", r.from?.role || "–", r.from?.net || "–", r.to?.name || "–", r.to?.role || "–", r.to?.net || "–"]) tr.append(K.el("td", null, c));
        const stTd = K.el("td"); stTd.append(stateBadge(r.state, viaPart)); tr.append(stTd);
        if (tab.state.chosen?.kind === "mate" && tab.state.chosen.id === item.id && tab.state.chosen.contact?.contact === r.from?.contact) tr.setAttribute("aria-selected", "true");
        tr.onclick = () => tab.choose({kind: "mate", id: item.id, contact: r.from ? {instance: r.from.instance, contact: r.from.contact} : undefined});
      } else {
        const w = item.wire, a = w.ends[0], b = w.ends[w.ends.length - 1];
        for (const c of ["#" + w.wire + " " + (a?.name || "–"), a?.role || "–", a?.net || "–", b?.name || "–", b?.role || "–", b?.net || "–"]) tr.append(K.el("td", null, c));
        const stTd = K.el("td"); stTd.append(stateBadge(w.state)); tr.append(stTd);
        if (tab.state.chosen?.kind === "run" && tab.state.chosen.id === item.id && tab.state.chosen.wire === w.wire) tr.setAttribute("aria-selected", "true");
        tr.onclick = () => tab.choose({kind: "run", id: item.id, wire: w.wire, contact: a ? {instance: a.instance, contact: a.contact} : undefined});
      }
    };
    const grid = tab.windowedTable(scroller, tbody, () => 7, paintRow, {rowHeight: 28, overscan: 10});

    function update() {
      const {rows, totalPins, badPins} = buildConnectionRows(tab, query);
      const seg = K.segmented([["all", "All " + totalPins], ["problems", "Problems " + badPins]], {value: tab.state.filter, size: "sm", label: "Filter connections", onChange: v => tab.set({filter: v})});
      bar.replaceChildren(...K.toolbar([seg, search, "->", small(t("assembly.show_overview"), {run: () => tab.set({view: "overview"})})], {label: "Connections"}).childNodes);
      grid.refresh(rows);
    }
    return {update, close() { grid.dispose(); }};
  }

  // ------------------------------------------------------------------ Quantities View
  async function exportTable(tab, kind) {
    try {
      const BOM = await G.WaffleLazy.need("WaffleBOM");
      const build = Array.isArray(tab.state.build) ? tab.state.build.filter(b => b.quantity > 0) : tab.state.build;
      const res = await tab.reader.ask("assembly.tables", {product: tab.given(), build, date: new Date().toISOString()}, {signal: tab.signal});
      const table = res.quantities, name = (tab.host.project().name || "Product") + "-quantities." + kind;
      const data = kind === "csv" ? BOM.csv(table) : kind === "html" ? BOM.html(table) : BOM.xlsx(table);
      if (tab.host.exportFile) await tab.host.exportFile(name, data); else tab.host.info("Prepared " + name + ".");
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  async function exportConnections(tab) {
    try {
      const BOM = await G.WaffleLazy.need("WaffleBOM");
      const build = Array.isArray(tab.state.build) ? tab.state.build.filter(b => b.quantity > 0) : tab.state.build;
      const res = await tab.reader.ask("assembly.tables", {product: tab.given(), build, date: new Date().toISOString()}, {signal: tab.signal});
      const activeId = tab.state.variant?.id ?? null;
      const entry = (res.connections || []).find(c => (c.variant ?? null) === activeId) || res.connections?.[0];
      if (!entry) return;
      const name = (tab.host.project().name || "Product") + "-connections.csv";
      const data = BOM.csv(entry.table);
      if (tab.host.exportFile) await tab.host.exportFile(name, data); else tab.host.info("Prepared " + name + ".");
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  async function exportStep(tab) {
    try {
      const product = tab.given(), variant = tab.state.variant?.id ?? null;
      if (typeof tab.reader.models === "function") await tab.reader.models(product, {use: "shape", variant, signal: tab.signal});
      if (tab.signal.aborted) return;
      const res = await tab.reader.ask("assembly.step", {product, variant}, {signal: tab.signal});
      if (tab.signal.aborted || !res) return;
      const name = res.name || (tab.host.project().name || "Product") + ".step";
      if (tab.host.exportFile) await tab.host.exportFile(name, res.data, {manufacturing: true});
      tab.host.info(t("assembly.export.step_done", {name, boards: plural(res.stats?.placedBoards ?? 0, "board")}));
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  const exportMenuItems = tab => [
    {label: t("assembly.export.step"), enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportStep(tab)},
    {label: t("assembly.export.connections"), enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportConnections(tab)},
    {label: "Quantities CSV…", enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportTable(tab, "csv")},
    {label: "Quantities Excel (.xlsx)…", enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportTable(tab, "xlsx")},
    {label: "Quantities HTML…", enabled: !tab.state.reading && tab.state.model.instances.size > 0, run: () => exportTable(tab, "html")}
  ];

  async function openCablePage(tab, cableId) {
    try {
      await G.WaffleLazy.need("WaffleAssemblyRelease");
      const cable = tab.state.model.cables.get(cableId);
      if (!cable) return;
      const html = G.WaffleCableSheet.page(cable, {}), name = (cable.name || "cable") + ".html";
      if (tab.host.exportFile) await tab.host.exportFile(name, html); else tab.host.info("Prepared " + name + ".");
    } catch (e) { if (e?.name !== "AbortError") tab.host.info(e.message); }
  }

  function paintQuantities(page, tab, uiState) {
    const {quantities: q, jobs, productVariants, build} = tab.state, hasVs = productVariants.length > 0, oneMode = uiState.qtyMode === "one";
    const exportBtn = K.menuButton(t("assembly.export"), exportMenuItems(tab));
    const barItems = hasVs ? [
      K.segmented([["one", t("assembly.one_product")], ["build", t("assembly.this_build")]], {value: uiState.qtyMode, size: "sm", label: "Count for", onChange: v => { uiState.qtyMode = v; paintQuantities(page, tab, uiState); }}),
      "->", small(t("assembly.change_numbers"), {run: () => tab.command("assembly-release")}), exportBtn
    ] : [K.statusLine("For " + plural(typeof build === "number" ? build : 1, "product")), "->", exportBtn];
    const bar = K.toolbar(barItems, {label: "Quantities"}), body = K.el("div", "asm-quantities");
    if (!q) { body.append(K.statusLine(t("assembly.counting"))); page.replaceChildren(bar, body); return; }

    const builds = q.builds || [{id: null, name: t("assembly.base_design"), quantity: typeof build === "number" ? build : 1}], multi = builds.length > 1;
    const numCols = multi ? [...builds.map(b => oneMode ? b.name : `${b.name} × ${b.quantity}`), ...(oneMode ? [] : ["Total"])] : ["Each", "Total"];
    const fillNums = (tr, item) => {
      if (multi) {
        builds.forEach((b, i) => { const val = oneMode ? (b.quantity ? Math.round((item.by?.[i] || 0) / b.quantity) : 0) : (item.by?.[i] || 0); tr.append(K.el("td", "is-number", val ? String(val) : "–")); });
        if (!oneMode) tr.append(K.el("td", "is-number", String(item.quantity ?? 0)));
      } else tr.append(K.el("td", "is-number", item.each != null ? String(item.each) : "–"), K.el("td", "is-number", String(item.quantity ?? 0)));
    };
    if (!q.complete) body.append(K.notice({tone: "warning", text: "Incomplete: one or more boards or schematics could not be read."}));
    if (q.own > 0) body.append(K.notice({tone: "info", text: `${plural(q.own, "part")} drawn in this project are not on an installed board and are not counted here.`}));
    const jobByKey = new Map((jobs?.jobs || []).map(j => [j.key, j]));
    body.append(K.section(t("assembly.boards_order"), {count: q.boards.length}, K.analysisTable(["Board", "Rev", "Size / Stack", "Fitted as", ...numCols], q.boards, b => {
      const tr = K.el("tr"), facts = jobByKey.get(b.job)?.facts;
      const spec = facts ? [facts.layers ? facts.layers + "L" : "", facts.size ? `${facts.size[0]}×${facts.size[1]} mm` : ""].filter(Boolean).join(", ") : "–";
      tr.append(K.el("td", null, b.name), K.el("td", null, revLabel(b.revision)), K.el("td", null, spec || "–"), K.el("td", null, b.variant?.name || t("assembly.base_design")));
      fillNums(tr, b); return tr;
    }, {tableClass: "ui-table asm-table", empty: "No bare boards to order."})));
    if (q.cables?.length) {
      const cableTbl = K.analysisTable(["Cable", "Description", "Supplied", ...numCols, ""], q.cables, c => {
        const tr = K.el("tr"), actTd = K.el("td"); actTd.append(small(t("assembly.cable_page"), {run: () => openCablePage(tab, c.cable)}));
        tr.append(K.el("td", null, c.name), K.el("td", null, c.text), K.el("td", null, {parts: "As parts", drawing: "To drawing", ready: "Ready made"}[c.supply] || c.supply));
        fillNums(tr, c); tr.append(actTd); return tr;
      }, {tableClass: "ui-table asm-table"});
      const ths = cableTbl.querySelectorAll("th");
      if (ths.length) { ths[0].style.inlineSize = "12%"; ths[1].style.inlineSize = "24%"; ths[2].style.inlineSize = "12%"; ths[ths.length - 1].style.inlineSize = "96px"; }
      body.append(K.section(t("assembly.cables_make"), {count: q.cables.length}, cableTbl));
    }
    if (q.harness?.length) body.append(K.section(t("assembly.harnesses"), {count: q.harness.length}, K.analysisTable(["Harness", "Connection", "Wires", ...numCols], q.harness, h => {
      const tr = K.el("tr"); tr.append(K.el("td", null, h.name), K.el("td", null, h.installed || ""), K.el("td", "is-number", String(h.wires ?? 0))); fillNums(tr, h); return tr;
    }, {tableClass: "ui-table asm-table"})));
    body.append(K.section(t("assembly.parts_buy"), {count: q.parts.length}, K.analysisTable(["Comment", "Footprint", "Part number", "Manufacturer", ...numCols], q.parts, p => {
      const tr = K.el("tr"); tr.append(K.el("td", null, p.comment || "–"), K.el("td", null, p.footprint || "–"), K.el("td", null, p.mpn || "–"), K.el("td", null, p.manufacturer || "–")); fillNums(tr, p); return tr;
    }, {tableClass: "ui-table asm-table", empty: "No parts to buy."})));
    page.replaceChildren(bar, body);
  }

  // ------------------------------------------------------------------ Bottom Details Panel
  function paintProblemsDetail(tab) {
    const {findings, report, model, variant} = tab.state, rows = [];
    for (const f of findings?.active || []) {
      const raw = f.raw || (report?.findings || []).find(r => f.key.endsWith(r.key)), owner = raw?.owner, acts = [];
      if (owner) acts.push(small("Open " + owner.name, {run: () => tab.openChild({name: owner.name, project: {id: owner.project}})}));
      if (f.check === "assembly.child-newer") acts.push(small(t("assembly.review_update"), {run: () => tab.command("assembly-review-update")}));
      if (f.check === "assembly.cable-loose" && raw?.meta?.path && variant && !model.readOnly) acts.push(small("Leave out too", {run: () => tab.edit([{op: "choose", id: raw.meta.path, variant: variant.id, values: {installed: false}}])}));
      if (!f.final && !model.readOnly) acts.push(small(t("assembly.waive"), {run: () => tab.waiveFinding(f)}));
      const r = K.row({
        title: f.text,
        detail: [owner && `In ${owner.name}, corrected there`, raw?.places?.length > 1 && `At ${plural(raw.places.length, "place")}`].filter(Boolean).join(" · ") || null,
        lead: K.dot(severityTone(f.severity), {label: f.severity}), actions: acts, reveal: false
      });
      r.addEventListener("click", ev => {
        if (ev.target.closest("button")) return;
        const pl = (f.places || [])[0];
        if (pl?.path) tab.choose({kind: "instance", id: pl.path});
        else if (pl?.id && model.mates.has(pl.id)) tab.choose({kind: "mate", id: pl.id});
        else if (pl?.id && model.runs.has(pl.id)) tab.choose({kind: "run", id: pl.id});
      });
      rows.push(r);
    }
    for (const w of findings?.waived || []) {
      const v = w.violation || w, rec = w.record || w.waiver;
      const acts = rec?.store !== "child" && rec?.id && !model.readOnly ? [small(t("assembly.remove_waiver"), {run: () => tab.removeWaiver(rec.id)})] : [];
      rows.push(K.row({title: v.text, detail: (rec?.from ? `Waived in ${rec.from}: ` : "Waived: ") + (rec?.note || ""), meta: metaOf(K.badge(t("assembly.waived"), "info")), actions: acts, reveal: false}));
    }
    for (const st of findings?.stale || []) {
      const rec = st.record || st;
      rows.push(K.row({title: rec.title || rec.check, detail: rec.note || "", meta: metaOf(K.badge(t("assembly.stale"), "warning")), actions: !model.readOnly ? [small(t("assembly.remove_waiver"), {run: () => tab.removeWaiver(rec.id)})] : [], reveal: false}));
    }
    const emptyText = model.mates.size || model.runs.size ? t("assembly.all_joined") : t("assembly.no_connections");
    return [K.section(t("assembly.problems_hints"), {count: rows.length || undefined}, rows.length ? K.list(rows, {role: "list", label: t("assembly.problems_hints")}) : K.statusLine(emptyText))];
  }

  function paintSourceDetail(tab, srcId) {
    const {model} = tab.state, src = model.sources.get(srcId);
    if (!src) return paintProblemsDetail(tab);
    const mine = [...model.instances.values()].filter(i => i.source === srcId).sort(byName);
    const supplySel = K.select([["made", t("assembly.supply.made")], ["bought", t("assembly.supply.bought")], ["none", t("assembly.supply.none")]], {
      value: src.supply || "made", disabled: model.readOnly, label: "Supply",
      onChange: v => tab.edit([{op: "set", id: src.id, values: {supply: v === "made" ? undefined : v}}])
    });
    const acts = [
      small(t("assembly.open_board"), {run: () => tab.openChild(src)}),
      !model.readOnly && small(t("assembly.review_update"), {run: () => tab.command("assembly-review-update")}),
      !model.readOnly && src.pcb !== null && small(t("assembly.contacts"), {run: () => tab.command("assembly-contacts")}),
      !model.readOnly && small(t("assembly.locate"), {run: () => tab.command("assembly-locate")})
    ].filter(Boolean);
    const left = K.section(src.name, {actions: acts}, K.propRow("Revision", revLabel(src.revision)), K.propRow("Project", src.project.path || src.project.id), K.propRow("Supply", supplySel));
    const instRows = mine.map(i => { const r = K.row({title: i.name, icon: src.pcb === null ? "project" : "board", meta: metaOf(i.variant || t("assembly.base_design"))}); r.addEventListener("click", () => tab.choose({kind: "instance", id: i.id})); return r; });
    const cols = K.el("div", "asm-cols"); cols.append(left, K.section("Installed", {count: mine.length}, K.list(instRows, {role: "list", label: "Installed"})));
    return [cols];
  }

  function paintInstanceDetail(tab, path, uiState, onToggleMod) {
    const {model, report, boards, variant} = tab.state, deep = path.includes("/");
    const node = (report?.tree || []).find(n => n.path === path), inst = !deep ? model.instances.get(path) : null;
    const src = inst ? model.sources.get(inst.source) : null, board = boards.find(b => b.instance === path);
    if (!node && !inst) return paintProblemsDetail(tab);
    const name = node?.name || inst?.name || path, installed = node ? node.installed : inst?.installed !== false;
    if (deep) {
      const decider = node?.by?.name || "Module";
      return [K.section(name, {}, K.notice({tone: "info", text: t("assembly.decides", {name: decider}), actions: [K.button("Open " + decider, {size: "sm", run: () => tab.openChild({name: decider, project: {id: node?.by?.project || node?.project}})})]}),
        K.propRow("Board", (node?.title || name) + " " + revLabel(node?.revision)), K.propRow("Variant", node?.variant?.name || t("assembly.base_design")))];
    }
    if (!installed && variant) {
      const whyBox = K.el("div"); whyBox.append(K.statusLine("Checking why…"));
      void tab.reader.ask("assembly.why", {product: tab.given(), variant: variant.id, path}, {signal: tab.signal}).then(res => {
        const steps = (res?.steps || []).map((st, idx) => K.row({title: st.product + (st.variant ? ", " + st.variant : ""), detail: st.says, meta: idx === 0 && st.here ? metaOf(K.badge("Decided here", "info")) : null}));
        whyBox.replaceChildren(steps.length ? K.list(steps, {role: "list", label: "Why"}) : K.statusLine("Not installed in " + variant.name + "."));
      }, () => { /* silent: probe */ });
      const left = K.section(name, {actions: !model.readOnly ? [small(t("assembly.install_in", {name: variant.name}), {run: () => tab.edit([{op: "choose", id: inst.id, variant: variant.id, values: {installed: true}}])})] : []},
        K.propRow(variant.name, t("assembly.not_installed")), K.propRow(t("assembly.base_design"), inst.installed === false ? t("assembly.not_installed") : "Installed"));
      const cols = K.el("div", "asm-cols"); cols.append(left, K.section(t("assembly.why_out", {name}), {}, whyBox)); return [cols];
    }
    const acts = [
      src && small(t("assembly.open_board"), {run: () => tab.openChild(src)}),
      !model.readOnly && variant && small(t("assembly.leave_out", {name: variant.name}), {run: () => tab.edit([{op: "choose", id: inst.id, variant: variant.id, values: {installed: false}}])}),
      !model.readOnly && small(variant ? t("assembly.remove_all") : t("assembly.remove"), {run: () => tab.edit([{op: "remove", id: inst.id}]).then(ok => { if (ok) tab.choose(null); })})
    ].filter(Boolean);
    const nameField = K.field({value: inst.name, disabled: model.readOnly, label: "Name"});
    nameField.addEventListener("change", () => { if (nameField.value.trim() && nameField.value.trim() !== inst.name) void tab.edit([{op: "set", id: inst.id, values: {name: nameField.value.trim()}}]); });
    const left = K.section(variant ? `${name} · ${variant.name}` : name, {actions: acts}, K.propRow("Name", nameField), K.propRow(src?.pcb === null ? "Product" : "Board", (src?.name || "") + " " + revLabel(src?.revision)), K.propRow("Variant", node?.variant?.name || t("assembly.base_design")));
    let right;
    if (src?.pcb === null) {
      const kids = (report?.tree || []).filter(x => x.up === path), isOpen = uiState.openModules.has(path);
      const kidRows = kids.map(k => { const r = K.row({title: k.name, icon: k.product ? "project" : "board", meta: metaOf(k.variant?.name, revLabel(k.revision))}); r.addEventListener("click", () => tab.choose({kind: "instance", id: k.path})); return r; });
      right = K.section("Inside", {actions: [small(isOpen ? "Close" : "Show inside", {run: () => onToggleMod(path)}), small("Open " + (src.name || "product"), {run: () => tab.openChild(src)})], note: t("assembly.decides", {name: src.name + " " + revLabel(src.revision)})}, kidRows.length ? K.list(kidRows, {role: "list", label: "Inside"}) : K.statusLine("No boards inside."));
    } else {
      const emptySet = new Set(Rows.settled(inst, variant?.id ?? null).empty || []), faces = board?.interfaces || [];
      const faceRows = faces.map(f => {
        const isEmpty = emptySet.has(f.id) || emptySet.has(f.name);
        const toggleEmpty = () => {
          const next = new Set(emptySet); if (isEmpty) { next.delete(f.id); next.delete(f.name); } else next.add(f.id);
          const list = [...next];
          void tab.edit([variant ? {op: "choose", id: inst.id, variant: variant.id, values: {empty: list}} : {op: "set", id: inst.id, values: {empty: list.length ? list : undefined}}]);
        };
        const rActs = !model.readOnly ? [
          K.menuButton("Actions", [
            {label: t("assembly.connect"), run: () => tab.command("assembly-connect")},
            {label: t("assembly.joint_stmt"), run: async () => (await G.WaffleLazy.need("WaffleAssemblyDialogs")).jointStatement(tab, inst.id, f.id)},
            {label: isEmpty ? "Clear empty" : t("assembly.stays_empty"), run: toggleEmpty}
          ], {size: "sm"})
        ] : [];
        return K.row({title: f.name, icon: "link", meta: metaOf(isEmpty && K.badge(t("assembly.stays_empty"), "info"), plural(f.contacts?.length || 0, "contact")), actions: rActs, reveal: false});
      });
      right = K.section("Connectors", {}, faceRows.length ? K.list(faceRows, {role: "list", label: "Connectors"}) : K.statusLine("No published connectors."));
    }
    const cols = K.el("div", "asm-cols"); cols.append(left, right); return [cols];
  }

  function paintMateDetail(tab, mateId, activeContact, cleanups) {
    const {model, report} = tab.state, mate = model.mates.get(mateId);
    if (!mate) return paintProblemsDetail(tab);
    const mRows = (report?.rows || []).filter(r => r.mate === mateId);
    const acts = !model.readOnly ? [
      small(t("assembly.edit"), {run: async () => (await G.WaffleLazy.need("WaffleAssemblyDialogs")).connect(tab, mateId)}),
      small(t("assembly.copy_pairing"), {run: () => tab.command("assembly-copy-pairing")}),
      small(t("assembly.remove"), {run: () => tab.edit([{op: "remove", id: mateId}]).then(ok => { if (ok) tab.choose(null); })})
    ] : [];
    const head = K.section(mate.name, {actions: acts, note: harnessText(mate) + (mate.partIsBoard ? " · Mounted board part" : "")});
    const faceBox = K.el("div");
    const drawn = Face.draw(faceBox, {
      sides: [
        {title: model.instances.get(mate.from[0])?.name || "From", up: "up", contacts: mRows.map(r => ({id: r.from.contact, name: r.from.name, at: r.from.at, fitted: r.from.fitted, net: r.from.net}))},
        {title: model.instances.get(mate.to[0])?.name || "To", up: "down", contacts: mRows.map(r => ({id: r.to.contact, name: r.to.name, at: r.to.at, fitted: r.to.fitted, net: r.to.net}))}
      ],
      pairs: mRows.map(r => ({from: r.from.contact, to: r.to.contact, state: r.state, via: r.via ? mate.harness?.parts?.find(p => p.id === r.via)?.comment : undefined})),
      chosen: activeContact?.contact ?? null, label: "Connector face of " + mate.name
    }, {choose: cid => { const hit = mRows.find(r => r.from.contact === cid || r.to.contact === cid); if (hit) tab.choose({kind: "mate", id: mateId, contact: {instance: hit.from.instance, contact: hit.from.contact}}); }});
    cleanups.push(() => drawn.close());

    let right;
    if (activeContact && report) {
      const tr = S.trace(report, activeContact.instance, activeContact.contact);
      const stepRows = (tr.rows || []).map((r, idx) => K.row({title: `${r.from?.name || "?"} (${r.from?.net || "–"}) → ${r.to?.name || "?"} (${r.to?.net || "–"})`, lead: K.count(idx + 1), meta: metaOf(stateBadge(r.state))}));
      right = K.section("Signal path", {actions: [small("All contacts", {run: () => tab.choose({kind: "mate", id: mateId})})]}, stepRows.length ? K.list(stepRows, {role: "list", label: "Signal path"}) : K.statusLine("Single contact."));
    } else {
      const pinTbl = K.analysisTable(["From", "Net", "To", "Net", "State"], mRows, r => {
        const tr = K.el("tr"); tr.append(K.el("td", null, r.from?.name || "–"), K.el("td", null, r.from?.net || "–"), K.el("td", null, r.to?.name || "–"), K.el("td", null, r.to?.net || "–"));
        const st = K.el("td"); st.append(stateBadge(r.state)); tr.append(st);
        tr.addEventListener("click", () => tab.choose({kind: "mate", id: mateId, contact: {instance: r.from.instance, contact: r.from.contact}}));
        return tr;
      }, {tableClass: "ui-table asm-table", empty: "No pins paired."});
      ["15%", "22%", "15%", "22%", "26%"].forEach((w, i) => { const th = pinTbl.querySelectorAll("th")[i]; if (th) th.style.inlineSize = w; });
      pinTbl.classList.add("asm-contacts");
      right = K.section("Contacts", {count: mRows.length}, pinTbl);
    }
    const cols = K.el("div", "asm-cols"); cols.dataset.face = ""; cols.append(faceBox, right);
    return [head, cols];
  }

  function paintRunDetail(tab, runId, cleanups) {
    const {model, report, fit} = tab.state, run = model.runs.get(runId);
    if (!run) return paintProblemsDetail(tab);
    const cable = model.cables.get(run.cable), wires = (report?.wires || []).filter(w => w.run === runId);
    const cableInfo = (report?.cables || []).find(c => c.run === runId), routeInfo = (fit?.cables || []).find(c => c.run === runId);
    const acts = [
      !model.readOnly && small(t("assembly.edit"), {run: async () => (await G.WaffleLazy.need("WaffleAssemblyDialogs")).connect(tab, runId)}),
      cable && small(t("assembly.cable_page"), {run: () => openCablePage(tab, cable.id)}),
      !model.readOnly && cableInfo?.wiring && small(t("assembly.accept_wiring"), {run: () => tab.edit([{op: "accept_wiring", run: runId, wiring: cableInfo.wiring, variant: tab.state.variant?.id ?? null}])}),
      !model.readOnly && small(t("assembly.remove"), {run: () => tab.edit([{op: "remove", id: runId}]).then(ok => { if (ok) tab.choose(null); })})
    ].filter(Boolean);
    const spanText = routeInfo?.spans?.[0]?.needs != null ? ` · Needs ${routeInfo.spans[0].needs} mm` : "";
    const head = K.section(run.name, {actions: acts, note: cableText(cable) + spanText});
    const notices = [];
    if (cableInfo?.assumed) notices.push(K.notice({tone: "info", title: t("assembly.assumed"), text: "Contact 1 is assumed at pad 1. Set the connector statement to confirm."}));
    const stripBox = K.el("div");
    const plugs = run.plugs.map((p, i) => ({title: model.instances.get(p.on[0])?.name || ("End " + (i + 1)), face: cable?.ends?.find(e => e.id === p.id)?.face || "front"}));
    const drawn = Face.drawStrip(stripBox, {
      title: run.name, kind: cable?.kind || "ribbon", ways: cable?.ways || wires.length,
      plugs, wires: wires.map(w => ({wire: w.wire, ends: w.ends, state: w.state, fault: w.state === "open"})),
      chosen: tab.state.chosen?.wire ?? null, label: "Cable " + run.name
    }, {choose: idx => tab.choose({kind: "run", id: runId, wire: wires[idx]?.wire ?? idx + 1})});
    cleanups.push(() => drawn.close());
    return [head, ...notices, stripBox];
  }

  function paintPartDetail(tab, partId) {
    const {model, variant} = tab.state, part = model.parts.get(partId);
    if (!part) return paintProblemsDetail(tab);
    const settled = Rows.settled(part, variant?.id ?? null);
    const qty = K.stepper({
      value: settled.quantity || 1, min: 1, max: Rows.LIMIT.quantity, disabled: model.readOnly, label: "Quantity",
      onChange: v => { if (Number.isInteger(v) && v >= 1) void tab.edit([variant ? {op: "choose", id: part.id, variant: variant.id, values: {quantity: v}} : {op: "set", id: part.id, values: {quantity: v}}]); }
    });
    return [K.section(part.name, {actions: !model.readOnly ? [small(t("assembly.remove"), {run: () => tab.edit([{op: "remove", id: partId}]).then(ok => { if (ok) tab.choose(null); })})] : []},
      K.propRow("Quantity", qty), K.propRow("Comment", settled.part?.comment || "–"), K.propRow("Part number", settled.part?.mpn || "–"),
      K.propRow("Manufacturer", settled.part?.manufacturer || "–"), ...(settled.thickness != null ? [K.propRow("Thickness", settled.thickness + " mm")] : []))];
  }

  // ------------------------------------------------------------------ Top Bar, Foot & 3D helpers
  function paintTopBar(topBar, tab) {
    const {model, productVariants, variant, build, reading} = tab.state, hasVs = productVariants.length > 0, ro = model.readOnly;
    const addCtrl = hasVs || model.parts.size ? K.menuButton(t("assembly.add_menu"), [
      {label: t("assembly.add"), enabled: !ro, run: () => tab.command("assembly-add-board")},
      {label: t("assembly.add_part"), enabled: !ro, run: () => tab.command("assembly-add-part")},
      {label: t("assembly.publish_conn"), enabled: !ro, run: () => tab.command("assembly-contacts")}
    ]) : K.button(t("assembly.add"), {size: "sm", disabled: ro, run: () => tab.command("assembly-add-board")});
    const items = [
      addCtrl,
      K.button(t("assembly.connect"), {size: "sm", disabled: ro || model.instances.size < 2, run: () => tab.command("assembly-connect")}),
      K.button(t("assembly.refresh"), {size: "sm", variant: "quiet", disabled: !!reading, run: () => tab.refresh({compare: true})}),
      K.menuButton(t("assembly.export"), exportMenuItems(tab))
    ];
    if ((tab.host.project().releases || []).some(r => r?.build?.format === "waffle-build-1")) items.push(K.button(t("assembly.releases"), {size: "sm", variant: "quiet", run: () => tab.command("assembly-releases")}));
    items.push("->");
    if (hasVs) items.push(K.toolbarField(t("assembly.variant"), K.select([["", t("assembly.base_design")], ...productVariants.map(v => [v.id, v.name])], {value: variant?.id || "", label: t("assembly.variant"), onChange: v => tab.switchVariant(v || null)})));
    else items.push(K.toolbarField(t("assembly.products"), K.stepper({value: typeof build === "number" ? build : 1, min: 1, max: Rows.LIMIT.quantity, label: t("assembly.products"), onChange: v => { if (Number.isInteger(v) && v >= 1) tab.set({build: v}); }})));
    items.push(K.button(t("assembly.release"), {size: "sm", variant: "primary", disabled: !!reading || !model.instances.size, run: () => tab.command("assembly-release")}));
    topBar.replaceChildren(...K.toolbar(items, {label: "Assembly actions"}).childNodes);
  }

  function paintNotices(noticeBox, tab) {
    const {model, missing} = tab.state, ro = model.readOnly;
    const notices = [];
    if (ro) notices.push(K.notice({tone: "warning", title: t("assembly.readonly.title"), text: t("assembly.readonly.text")}));
    const missList = missing || [];
    if (missList.length) notices.push(K.notice({
      tone: "danger",
      title: missList[0].text || "A board could not be read.",
      text: missList.length > 1 ? `And ${plural(missList.length - 1, "more board")} could not be read.` : undefined,
      actions: !ro ? [K.button(t("assembly.locate"), {size: "sm", run: () => { tab.choose({kind: "source", id: missList[0].source}); void tab.command("assembly-locate"); }})] : []
    }));
    const diags = tab.state.findings?.diagnostics || [];
    if (diags.length) notices.push(K.notice({
      tone: "warning",
      text: diags[0].text + (diags.length > 1 ? ` (${plural(diags.length - 1, "more note")})` : "")
    }));
    if (tab.state.error) notices.push(K.notice({tone: "danger", text: tab.state.error}));
    noticeBox.replaceChildren(...notices);
  }

  function paintFoot(footBox, tab) {
    const {model, report, reading, readAt, findings, before, missing} = tab.state;
    const boardsN = report?.tree ? report.tree.filter(n => !n.product && n.installed).length : model.instances.size, connsN = model.mates.size + model.runs.size;
    const errs = (findings?.active || []).filter(f => isErrorSev(f.severity)), hints = (findings?.active || []).filter(f => !isErrorSev(f.severity));
    const text = reading ? `Reading ${reading.name || "boards"} (${reading.done} of ${reading.total})…` :
      (missing?.length ? "Incomplete: " : "") + [`${plural(boardsN, "board")} from ${plural(model.sources.size, "project")}`, plural(connsN, "connection"), errs.length ? plural(errs.length, "error") : "no errors", hints.length ? plural(hints.length, "hint") : "", readAt ? "Read from disk at " + timeText(readAt) : ""].filter(Boolean).join(" · ");
    const actions = K.el("div", "asm-foot-actions");
    if (before?.steps?.length) actions.append(small(t("assembly.release_first_btn", {n: before.steps.length}), {run: () => tab.command("assembly-release")}));
    if (errs.length) actions.append(small(errs.length > 1 ? t("assembly.next_error") : t("assembly.show_error"), {run: () => { const pl = (errs[0].places || [])[0]; tab.choose(pl?.path ? {kind: "instance", id: pl.path} : null); if (tab.state.view === "quantities") tab.set({view: "overview"}); }}));
    footBox.replaceChildren(K.statusLine(text, {tone: missing?.length ? "warning" : undefined}), actions);
  }

  async function ensure3DView(stage, det, tab, ref, paintDetailInto) {
    const paintDet = () => {
      paintDetailInto(det);
      const inst = tab.state.chosen?.kind === "instance" ? tab.state.chosen.id : null;
      if (inst && ref.mod) det.append(...(ref.mod.sections(tab, inst) || []));
    };
    if (ref.current) { ref.current.show?.(); paintDet(); return; }
    if (ref.loading) { paintDet(); return; }
    ref.loading = true;
    try {
      const M3D = await G.WaffleLazy.need("WaffleAssembly3D");
      ref.loading = false;
      if (tab.signal.aborted) return;
      ref.mod = M3D;
      stage.replaceChildren();
      ref.current = M3D.open(stage, tab);
      if (tab.state.view !== "3d") { ref.current.hide?.(); return; }
      paintDet();
    } catch {
      /* silent: probe. 3D viewer stub not built yet; show empty/fallback state cleanly. */
      ref.loading = false;
      const hasPoses = [...tab.state.model.instances.values()].some(i => i.pose), firstInst = [...tab.state.model.instances.values()][0];
      const fallback = K.el("div", "asm-stage-empty");
      fallback.append(K.empty({title: hasPoses ? t("assembly.3d.unavailable") : t("assembly.3d.empty"), centred: true, actions: !hasPoses && firstInst && !tab.state.model.readOnly ? [K.button(t("assembly.3d.place_first"), {run: () => tab.edit([{op: "place", instance: firstInst.id, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}}])})] : []}));
      stage.replaceChildren(fallback); paintDetailInto(det);
    }
  }

  // ------------------------------------------------------------------ Mount
  function mount(el, tab) {
    const root = K.el("div", "asm"), topBar = K.el("div", "ui-toolbar asm-bar"), noticeBox = K.el("div", "asm-notice"), emptyBox = K.el("div", "asm-void");
    const split = K.el("div", "ui-split asm-split"), sideBox = K.el("div", "asm-side"), mainBox = K.el("div", "asm-main"), footBox = K.el("div", "asm-foot");
    const liveRegion = K.el("div", "asm-live"); liveRegion.setAttribute("role", "status");
    let sideW = 264, detailH = 264, detailCleanups = [], variantsMount = null;
    const view3DRef = {current: null, mod: null, loading: false}, uiState = {foldedOut: true, openModules: new Set(), openGroups: new Map(), qtyMode: "build"};
    split.append(sideBox, K.splitter({orientation: "vertical", label: "Resize sidebar", onResize(d) { sideW = Math.max(180, Math.min(420, sideW + d)); split.style.setProperty("--ui-split-list", sideW + "px"); }}), mainBox);
    root.append(topBar, noticeBox, emptyBox, split, footBox, liveRegion); el.append(root);

    const tabsWrap = K.el("div"), pageWrap = K.el("div", "asm-page"); pageWrap.dataset.view = "overview"; mainBox.append(tabsWrap, pageWrap);
    const ovBar = K.el("div", "ui-toolbar"), ovStage = K.el("div", "asm-stage"), ovDetail = K.el("div", "asm-detail"), ovSplit = K.el("div", "ui-split asm-over");
    ovSplit.dataset.orientation = "vertical";
    ovSplit.append(ovStage, K.splitter({orientation: "horizontal", label: "Resize details", onResize(d) { detailH = Math.max(110, Math.min(460, detailH - d)); ovSplit.style.setProperty("--ui-split-detail", detailH + "px"); }}), ovDetail);
    const toggleMod = path => { if (uiState.openModules.has(path)) uiState.openModules.delete(path); else uiState.openModules.add(path); paintSidebar(sideBox, tab, uiState, toggleMod); overview.update(false); };
    const overview = createOverview(ovStage, tab, uiState, toggleMod);

    const connPage = K.el("div", "asm-page"), connView = createConnectionsView(connPage, tab), connDetail = K.el("div", "asm-detail"), connSplit = K.el("div", "ui-split asm-over");
    connSplit.dataset.orientation = "vertical";
    connSplit.append(connPage, K.splitter({orientation: "horizontal", label: "Resize details", onResize(d) { detailH = Math.max(110, Math.min(460, detailH - d)); connSplit.style.setProperty("--ui-split-detail", detailH + "px"); }}), connDetail);
    const varHost = K.el("div", "asm-page"), qtyPage = K.el("div", "asm-page"), view3DPage = K.el("div", "asm-page");
    view3DPage.dataset.view = "3d";
    const view3DStage = K.el("div", "asm-stage"), view3DDetail = K.el("div", "asm-detail"), view3DSplit = K.el("div", "ui-split asm-over");
    view3DSplit.dataset.orientation = "vertical";
    view3DSplit.append(view3DStage, K.splitter({orientation: "horizontal", label: "Resize 3D details", onResize(d) { detailH = Math.max(110, Math.min(460, detailH - d)); view3DSplit.style.setProperty("--ui-split-detail", detailH + "px"); }}), view3DDetail);
    view3DPage.append(view3DSplit);

    function paintDetailInto(target) {
      for (const fn of detailCleanups) fn(); detailCleanups = [];
      const c = tab.state.chosen; target.closest(".asm-over")?.toggleAttribute("data-rest", !c);
      const nodes = !c ? paintProblemsDetail(tab) : c.kind === "source" ? paintSourceDetail(tab, c.id) : c.kind === "instance" ? paintInstanceDetail(tab, c.id, uiState, toggleMod) :
        c.kind === "mate" ? paintMateDetail(tab, c.id, c.contact, detailCleanups) : c.kind === "run" ? paintRunDetail(tab, c.id, detailCleanups) :
        c.kind === "part" ? paintPartDetail(tab, c.id) : paintProblemsDetail(tab);
      target.replaceChildren(...nodes);
    }

    function paintOverviewToolbar() {
      const mods = (tab.state.report?.tree || []).filter(n => n.product && n.installed);
      const items = [K.segmented([["out", t("assembly.folded_out")], ["in", t("assembly.in_place")]], {value: uiState.foldedOut ? "out" : "in", size: "sm", label: "Board layout", onChange: v => { uiState.foldedOut = v === "out"; overview.update(true); }})];
      if (mods.length > 1) items.push(
        small(t("assembly.open_all"), {disabled: mods.every(m => uiState.openModules.has(m.path)), run: () => { mods.forEach(m => uiState.openModules.add(m.path)); paintSidebar(sideBox, tab, uiState, toggleMod); overview.update(true); paintOverviewToolbar(); }}),
        small(t("assembly.close_all"), {disabled: !uiState.openModules.size, run: () => { uiState.openModules.clear(); paintSidebar(sideBox, tab, uiState, toggleMod); overview.update(true); paintOverviewToolbar(); }})
      );
      items.push("->", K.iconButton("minus", t("assembly.zoom_out"), {size: "sm", run: () => overview.zoom(1 / 1.3)}), K.iconButton("plus", t("assembly.zoom_in"), {size: "sm", run: () => overview.zoom(1.3)}), K.iconButton("fit", t("assembly.fit"), {size: "sm", run: () => overview.fit()}));
      ovBar.replaceChildren(...K.toolbar(items, {label: "Overview"}).childNodes);
    }

    async function showView() {
      const v = tab.state.view; pageWrap.dataset.view = v;
      if (v !== "3d") view3DRef.current?.hide?.();
      if (v === "overview") { pageWrap.replaceChildren(ovBar, ovSplit); paintOverviewToolbar(); overview.update(false); paintDetailInto(ovDetail); }
      else if (v === "connections") { pageWrap.replaceChildren(connSplit); connView.update(); paintDetailInto(connDetail); }
      else if (v === "variants") {
        pageWrap.replaceChildren(varHost);
        if (!variantsMount) { const VMod = await G.WaffleLazy.need("WaffleAssemblyVariantsView"); if (!tab.signal.aborted && tab.state.view === "variants") variantsMount = VMod.mount(varHost, tab); }
      } else if (v === "quantities") { pageWrap.replaceChildren(qtyPage); paintQuantities(qtyPage, tab, uiState); }
      else if (v === "3d") {
        if (pageWrap.firstChild !== view3DPage) pageWrap.replaceChildren(view3DPage);
        void ensure3DView(view3DStage, view3DDetail, tab, view3DRef, paintDetailInto);
      }
    }

    function paintAll(changed = null) {
      const {model} = tab.state, isEmpty = !model.sources.size && !model.instances.size && !model.parts.size;
      emptyBox.hidden = !isEmpty; split.hidden = isEmpty; footBox.hidden = isEmpty;
      if (!changed || ["model", "productVariants", "variant", "build", "reading"].some(k => changed.has(k))) paintTopBar(topBar, tab);
      paintNotices(noticeBox, tab);
      if (isEmpty) {
        emptyBox.replaceChildren(K.empty({title: t("assembly.empty.title"), text: t("assembly.empty.text"), centred: true, actions: [K.button(t("assembly.add"), {variant: "primary", disabled: model.readOnly, run: () => tab.command("assembly-add-board")})]}));
        return;
      }
      if (!changed || changed.has("view") || changed.has("productVariants")) {
        const defs = [["overview", t("assembly.tab.overview")], ["connections", t("assembly.tab.connections")], ...(tab.state.productVariants.length ? [["variants", t("assembly.tab.variants")]] : []), ["quantities", t("assembly.tab.quantities")], ["3d", t("assembly.tab.3d")]];
        tabsWrap.replaceChildren(K.tabs(defs, {value: tab.state.view, strip: true, label: "Assembly views", onChange: v => tab.set({view: v})}));
      }
      paintSidebar(sideBox, tab, uiState, toggleMod);
      if (!changed || ["view", "report", "model", "chosen", "findings", "quantities", "jobs", "fit", "poses", "filter"].some(k => changed.has(k))) void showView();
      paintFoot(footBox, tab);
    }

    const stop = tab.on(names => paintAll(names));
    paintAll();
    return {close() { stop(); for (const fn of detailCleanups) fn(); detailCleanups = []; overview.close(); connView.close(); variantsMount?.close?.(); view3DRef.current?.close?.(); root.remove(); }};
  }

  return Object.freeze({mount, harnessText});
})();
