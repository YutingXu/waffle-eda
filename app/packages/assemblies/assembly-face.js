"use strict";
// Drawings for the Assembly tab:
//   draw(el, {sides: [Side, Side], pairs: [{from, to, state, via?}], chosen?, label}, {choose(contactId)}) -> {update(what), close()}
//     The connector face: both mating sides opened like a book along the board edge so meeting contacts align.
//     Pin 1 marked, unfitted contacts hollow/dashed, board-up arrow shown, harness via parts labelled.
//   drawStrip(el, {title, kind, ways, plugs, wires, chosen?, label}, {choose(wireIndex)}) -> {update(what), close()}
//     Laid-flat ribbon/FFC/table cable strip with conductor 1 marked edge (ribbon), front/back sockets, nets and faults.
//   drawBoard(el, {title, subtitle?, size?: [w, h], contacts?, highlights?, missing?, label}) -> {update(what), close()}
//     Clean board silhouette illustration for Add Board and Review Update.
globalThis.WaffleAssemblyFace = (() => {
  const G = globalThis, NS = "http://www.w3.org/2000/svg";
  const STRINGS = {
    "assembly.face.from": "From",
    "assembly.face.to": "To",
    "assembly.face.label": "Connector face",
    "assembly.face.up": "Up",
    "assembly.face.strip_label": "Cable laid flat",
    "assembly.face.marked_edge": "Marked edge (conductor 1)",
    "assembly.face.end_n": "End {n}",
    "assembly.face.this_face": "This face",
    "assembly.face.other_face": "Other face",
    "assembly.face.wire_n": "Wire {n}",
    "assembly.face.board": "Board"
  };
  const t = G.WaffleI18n.define(STRINGS);
  const svgEl = (doc, tag, attrs = {}, text) => {
    const n = doc.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v));
    if (text != null) n.textContent = String(text);
    return n;
  };
  const clip = (s, n = 14) => { const str = String(s ?? ""); return str.length > n ? str.slice(0, n - 1) + "…" : str; };

  function placeContacts(contacts, x0, x1, yMid) {
    const list = contacts || [];
    if (!list.length) return [];
    const pts = list.map((c, i) => ({c, i, x: Array.isArray(c.at) && Number.isFinite(c.at[0]) ? c.at[0] : i * 2.54, y: Array.isArray(c.at) && Number.isFinite(c.at[1]) ? c.at[1] : 0}));
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y; }
    const spanX = Math.max(maxX - minX, 1), spanY = maxY - minY;
    const w = Math.max(40, x1 - x0), h = spanY > 0.1 ? 26 : 0;
    return pts.map(p => ({
      ...p,
      sx: list.length === 1 ? (x0 + x1) / 2 : x0 + ((p.x - minX) / spanX) * w,
      sy: h ? yMid + ((p.y - minY) / Math.max(spanY, 1) - 0.5) * h : yMid
    }));
  }

  function renderFace(doc, what, on) {
    const sides = what?.sides || [{title: t("assembly.face.from"), contacts: []}, {title: t("assembly.face.to"), contacts: []}];
    const pairs = what?.pairs || [], chosen = what?.chosen ?? null;
    const maxN = Math.max(sides[0]?.contacts?.length || 0, sides[1]?.contacts?.length || 0, 1);
    const W = Math.max(320, Math.min(540, 100 + maxN * 42)), H = 218;
    const svg = svgEl(doc, "svg", {class: "asm-svg", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": what?.label || t("assembly.face.label")});
    const padX = 52, topY = 58, botY = 160;

    // Two board strips opened like a book, with dedicated title rows above/below so labels never collide with pins
    svg.append(svgEl(doc, "text", {x: 16, y: 17}, clip(sides[0]?.title || t("assembly.face.from"), 30)));
    svg.append(svgEl(doc, "rect", {class: "asm-svg-board", x: 12, y: 24, width: W - 24, height: 56, rx: 4}));
    svg.append(svgEl(doc, "rect", {class: "asm-svg-board", x: 12, y: 138, width: W - 24, height: 56, rx: 4}));
    svg.append(svgEl(doc, "text", {x: 16, y: 210}, clip(sides[1]?.title || t("assembly.face.to"), 30)));

    // Up-direction arrows on right margin
    for (const [side, y] of [[sides[0], 52], [sides[1], 166]]) {
      const up = side?.up || "up";
      const ax = W - 26;
      svg.append(svgEl(doc, "path", {class: "asm-svg-axis", d: up === "down" ? `M${ax} ${y - 8}v16m-3-4 3 4 3-4` : `M${ax} ${y + 8}v-16m-3 4 3-4 3 4`}));
      svg.append(svgEl(doc, "text", {class: "asm-svg-muted", x: ax, y: y + (up === "down" ? -11 : 17), "text-anchor": "middle"}, t("assembly.face.up")));
    }

    const topPts = placeContacts(sides[0]?.contacts, padX, W - padX - 14, topY);
    const botPts = placeContacts(sides[1]?.contacts, padX, W - padX - 14, botY);
    const posA = new Map(topPts.map(p => [p.c.id, p])), posB = new Map(botPts.map(p => [p.c.id, p]));
    const stateByContact = new Map();

    // Wires between contacts
    for (const p of pairs) {
      const a = posA.get(p.from), b = posB.get(p.to);
      if (!a || !b) continue;
      const isChosen = chosen != null && (chosen === p.from || chosen === p.to);
      const st = p.state || "joined";
      if (st === "open" || st === "fault" || st === "unknown") {
        stateByContact.set(p.from, st); stateByContact.set(p.to, st);
      }
      const line = svgEl(doc, "line", {class: "asm-svg-wire", x1: a.sx, y1: a.sy + 9, x2: b.sx, y2: b.sy - 9, "data-state": st, ...(isChosen && {"data-chosen": "true"})});
      svg.append(line);
      if (p.via) {
        const mx = (a.sx + b.sx) / 2, my = (a.sy + b.sy) / 2;
        const label = clip(p.via, 10), bw = Math.max(28, label.length * 6.5 + 10);
        svg.append(svgEl(doc, "rect", {class: "asm-svg-via", x: mx - bw / 2, y: my - 9, width: bw, height: 18, rx: 3}));
        svg.append(svgEl(doc, "text", {x: mx, y: my + 4, "text-anchor": "middle"}, label));
      }
    }

    // Contacts on each side
    const paintSide = (pts, isTop) => {
      pts.forEach((p, idx) => {
        const c = p.c, isChosen = chosen != null && chosen === c.id;
        const st = stateByContact.get(c.id) || (c.fitted === false ? "open" : "joined");
        const g = svgEl(doc, "g", {tabindex: on?.choose ? "0" : null, role: on?.choose ? "button" : null, "aria-label": `${c.name || idx + 1}${c.net ? " (" + c.net + ")" : ""}`});
        const w = 14, h = 14;
        g.append(svgEl(doc, "rect", {
          class: "asm-svg-pad", x: p.sx - w / 2, y: p.sy - h / 2, width: w, height: h, rx: idx === 0 ? 1 : 3,
          "data-fitted": String(c.fitted !== false), "data-chosen": String(isChosen), "data-state": st
        }));
        if (idx === 0) g.append(svgEl(doc, "circle", {cx: p.sx - w / 2 - 4, cy: p.sy, r: 2, class: "asm-svg-pad"}));
        g.append(svgEl(doc, "text", {x: p.sx, y: isTop ? p.sy - 11 : p.sy + 19, "text-anchor": "middle", class: isChosen ? "asm-svg-chosen" : st === "open" || st === "fault" ? "asm-svg-fault" : null}, clip(c.name || String(idx + 1), 7)));
        if (on?.choose) {
          g.append(svgEl(doc, "rect", {class: "asm-svg-hit", x: p.sx - 14, y: p.sy - 18, width: 28, height: 36}));
          g.addEventListener("click", () => on.choose(c.id));
          g.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); on.choose(c.id); } });
        }
        svg.append(g);
      });
    };
    paintSide(topPts, true);
    paintSide(botPts, false);
    return svg;
  }

  /** Draws both sides of one connection as seen from the mating side. */
  function draw(el, what, on = {}) {
    const doc = el.ownerDocument || document;
    const well = doc.createElement("div");
    well.className = "ui-cad-well asm-well";
    let current = what;
    const paint = next => {
      current = next ?? current;
      well.replaceChildren(renderFace(doc, current, on));
    };
    paint(what);
    el.append(well);
    return {update: paint, close() { well.remove(); }};
  }

  function renderStrip(doc, what, on) {
    const plugs = what?.plugs || [], wires = what?.wires || [], kind = what?.kind || "ribbon";
    const ways = Math.max(wires.length, what?.ways || 0, 1);
    const cols = Math.max(plugs.length, 2), chosen = what?.chosen ?? null;
    const rowH = ways > 12 ? 14 : 16, topPad = 36, botPad = 22, leftPad = 86, rightPad = 86, colGap = cols > 2 ? 144 : 168;
    const W = leftPad + rightPad + (cols - 1) * colGap;
    const H = topPad + ways * rowH + botPad;
    const svg = svgEl(doc, "svg", {class: "asm-svg", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": what?.label || t("assembly.face.strip_label")});

    const xs = Array.from({length: cols}, (_, i) => leftPad + i * colGap);
    if (kind === "ribbon") svg.append(svgEl(doc, "text", {class: "asm-svg-muted", x: W / 2, y: 13, "text-anchor": "middle"}, t("assembly.face.marked_edge")));

    // Plug headers and socket rectangles
    plugs.forEach((p, i) => {
      const x = xs[i];
      svg.append(svgEl(doc, "text", {x, y: 25, "text-anchor": "middle"}, clip(p.title || t("assembly.face.end_n", {n: i + 1}), 16)));
      const sub = p.face === "back" ? t("assembly.face.other_face") : p.face === "front" ? t("assembly.face.this_face") : p.face || "";
      if (sub) svg.append(svgEl(doc, "text", {class: "asm-svg-muted", x, y: H - 6, "text-anchor": "middle"}, sub));
      svg.append(svgEl(doc, "rect", {class: "asm-svg-socket", x: x - 14, y: topPad - 5, width: 28, height: ways * rowH + 5, rx: 3, "data-face": p.face === "back" ? "back" : "front"}));
    });

    // Conductor lines
    for (let w = 0; w < ways; w++) {
      const wire = wires[w] || {wire: w + 1, ends: [], state: "unknown"};
      const y = topPad + w * rowH + rowH / 2;
      const isChosen = chosen === w || chosen === wire.wire;
      const st = wire.fault ? "fault" : wire.state || "joined";
      const g = svgEl(doc, "g", {tabindex: on?.choose ? "0" : null, role: on?.choose ? "button" : null, "aria-label": t("assembly.face.wire_n", {n: wire.wire ?? w + 1})});
      g.append(svgEl(doc, "line", {
        class: "asm-svg-wire", x1: xs[0] + 14, y1: y, x2: xs[cols - 1] - 14, y2: y,
        "data-first": String(kind === "ribbon" && w === 0), "data-chosen": String(isChosen), "data-state": st
      }));
      if (st === "fault") {
        const mx = (xs[0] + xs[cols - 1]) / 2;
        g.append(svgEl(doc, "path", {class: "asm-svg-wire", "data-state": "fault", d: `M${mx - 4} ${y - 4}l8 8m0-8l-8 8`}));
      }
      plugs.forEach((_, i) => {
        const end = wire.ends?.[i], x = xs[i];
        const pinLabel = end?.name ?? end?.terminal ?? String(w + 1);
        g.append(svgEl(doc, "text", {x, y: y + 4, "text-anchor": "middle", class: st === "fault" ? "asm-svg-fault" : isChosen ? "asm-svg-chosen" : null}, clip(pinLabel, 4)));
        if (end?.net) {
          if (i === 0) g.append(svgEl(doc, "text", {x: x - 20, y: y + 4, "text-anchor": "end", class: st === "fault" ? "asm-svg-fault" : "asm-svg-muted"}, clip(end.net, 11)));
          else if (i === cols - 1) g.append(svgEl(doc, "text", {x: x + 20, y: y + 4, "text-anchor": "start", class: st === "fault" ? "asm-svg-fault" : "asm-svg-muted"}, clip(end.net, 11)));
          else g.append(svgEl(doc, "text", {x: x + 18, y: y + 4, "text-anchor": "start", class: st === "fault" ? "asm-svg-fault" : "asm-svg-muted"}, clip(end.net, 8)));
        }
      });
      if (on?.choose) {
        g.append(svgEl(doc, "rect", {class: "asm-svg-hit", x: 0, y: y - rowH / 2, width: W, height: rowH}));
        g.addEventListener("click", () => on.choose(w));
        g.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); on.choose(w); } });
      }
      svg.append(g);
    }
    return svg;
  }

  /** Draws a ribbon, FFC or table cable laid flat. */
  function drawStrip(el, what, on = {}) {
    const doc = el.ownerDocument || document;
    const well = doc.createElement("div");
    well.className = "ui-cad-well asm-well asm-strip-well";
    let current = what;
    const paint = next => {
      current = next ?? current;
      well.replaceChildren(renderStrip(doc, current, on));
    };
    paint(what);
    el.append(well);
    return {update: paint, close() { well.remove(); }};
  }

  function renderBoard(doc, what) {
    const W = 216, H = 152, [bw, bh] = Array.isArray(what?.size) && what.size[0] > 0 && what.size[1] > 0 ? what.size : [100, 60];
    const scale = Math.min((W - 40) / bw, (H - 56) / bh);
    const rw = bw * scale, rh = bh * scale, ox = (W - rw) / 2, oy = (H - rh) / 2 + 4;
    const svg = svgEl(doc, "svg", {class: "asm-svg", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": what?.label || what?.title || t("assembly.face.board")});
    if (Array.isArray(what?.outline) && what.outline.length >= 3) {
      const pts = what.outline.map(([x, y]) => `${(ox + x * scale).toFixed(1)},${(oy + y * scale).toFixed(1)}`).join(" ");
      svg.append(svgEl(doc, "polygon", {class: "asm-svg-board", points: pts}));
    } else {
      svg.append(svgEl(doc, "rect", {class: "asm-svg-board", x: ox, y: oy, width: rw, height: rh, rx: 4}));
    }
    svg.append(svgEl(doc, "text", {x: W / 2, y: 17, "text-anchor": "middle"}, clip(what?.title || "", 26)));
    const dimText = Array.isArray(what?.size) && what.size[0] > 0 && what.size[1] > 0 ? `${Math.round(bw)}×${Math.round(bh)} mm` : "";
    const sub = [what?.subtitle, dimText].filter(Boolean).join(" · ");
    if (sub) svg.append(svgEl(doc, "text", {class: "asm-svg-muted", x: W / 2, y: H - 7, "text-anchor": "middle"}, clip(sub, 34)));
    const contacts = what?.contacts || [], highlights = new Set(what?.highlights || []), missing = new Set(what?.missing || []);
    const pts = contacts.filter(c => Array.isArray(c.at) && Number.isFinite(c.at[0]) && Number.isFinite(c.at[1]));
    let minX = 0, maxX = bw, minY = 0, maxY = bh;
    if (pts.length) {
      minX = Math.min(0, ...pts.map(c => c.at[0])); maxX = Math.max(bw, ...pts.map(c => c.at[0]));
      minY = Math.min(0, ...pts.map(c => c.at[1])); maxY = Math.max(bh, ...pts.map(c => c.at[1]));
    }
    const sx = x => ox + ((x - minX) / Math.max(1, maxX - minX)) * rw;
    const sy = y => oy + ((y - minY) / Math.max(1, maxY - minY)) * rh;
    for (const c of pts.slice(0, 120)) {
      const px = sx(c.at[0]), py = sy(c.at[1]);
      const hi = highlights.has(c.id) || highlights.has(c.name), gone = missing.has(c.id) || c.fitted === false;
      svg.append(svgEl(doc, "rect", {
        class: "asm-svg-pad", x: px - 3, y: py - 3, width: 6, height: 6, rx: 1,
        "data-fitted": String(!gone), "data-chosen": String(hi), "data-state": gone ? "open" : "joined"
      }));
      if (hi) svg.append(svgEl(doc, "circle", {class: "asm-svg-ring", cx: px, cy: py, r: 8}));
    }
    return svg;
  }

  /** Draws a compact board silhouette with its contacts and highlighted changes/faults. */
  function drawBoard(el, what) {
    const doc = el.ownerDocument || document;
    const well = doc.createElement("div");
    well.className = "ui-cad-well asm-well";
    const paint = next => well.replaceChildren(renderBoard(doc, next ?? what));
    paint(what);
    el.append(well);
    return {update: paint, close() { well.remove(); }};
  }

  return Object.freeze({draw, drawStrip, drawBoard});
})();
