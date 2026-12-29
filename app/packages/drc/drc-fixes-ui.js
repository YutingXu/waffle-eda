"use strict";
// The suggested DRC fixes on screen: the popover (offer), the Violation inspector's inline list (panel), the board
// preview and the "Fix" button of Messages rows. The checks and the fixes themselves are drc-fixes.js (WaffleDRCFixes);
// the DRC worker and the MCP server load only that.
globalThis.WaffleDRCFixesUI = (() => {
  const A = () => globalThis.Waffle, R = () => globalThis.WaffleRules;
  const {padsOf, dist, fixesFor, preview, apply, touchedBy, hasFix, LABEL} = globalThis.WaffleDRCFixes;

  // ------------------------------------------------------------------ UI
  let host = null, pop = null, popTrigger = null, show = null;   // show: {doc, base, fix, verdict}
  const el = (t, x, c) => WaffleNavCommon.el(t, x, c);
  function rulesOf(d) { return R().stored(d, host.project()) || R().defaults(); }
  function drawItem(ctx, i, defs, px, color) {
    ctx.strokeStyle = color; ctx.fillStyle = color;
    if (i.kind === "track" || i.kind === "graphic" && i.points && !i.fill) {
      ctx.lineWidth = Math.max(i.width || 0, 2 * px); ctx.beginPath(); ctx.moveTo(i.points[0][0], i.points[0][1]);
      for (const p of i.points.slice(1)) ctx.lineTo(p[0], p[1]); if (i.closed) ctx.closePath(); ctx.stroke();
    } else if (i.kind === "via") { ctx.beginPath(); ctx.arc(i.x, i.y, (i.diameter || .6) / 2, 0, Math.PI * 2); ctx.fill(); }
    else if (i.kind === "pad") { ctx.save(); ctx.translate(i.x, i.y); ctx.rotate((i.angle || 0) * Math.PI / 180); ctx.fillRect(-(i.w || .5) / 2, -(i.h || .5) / 2, i.w || .5, i.h || .5); ctx.restore(); }
    else if (i.kind === "part") {
      const def = defs.get(i.def), fp = A().placedFootprint(defs, i); if (!fp) return;
      ctx.lineWidth = 1.5 * px;
      for (const s of fp.shapes || []) if (s.points?.length > 1) { const pts = s.points.map(p => A().world(p, i)); ctx.lineWidth = Math.max(s.width || 0, 1.5 * px); ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (const p of pts.slice(1)) ctx.lineTo(p[0], p[1]); if (s.closed) ctx.closePath(); ctx.stroke(); }
      for (const p of padsOf({items: [i]}, defs)) { ctx.save(); ctx.translate(p.at[0], p.at[1]); ctx.rotate(p.angle * Math.PI / 180); ctx.lineWidth = 1.5 * px; ctx.strokeRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore(); }
    }
  }
  function overlay(ctx, {scale}) {
    const s = show; if (!s) return;
    const px = 1 / scale, base = new Map(s.base.items.map(i => [i.id, JSON.stringify(i)])), now = new Set(s.doc.items.map(i => i.id));
    ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
    // Removed: dashed red. Changed or added: bright cyan. Library edits: every instance of the footprint.
    ctx.globalAlpha = .9; ctx.setLineDash([5 * px, 4 * px]);
    for (const i of s.base.items) if (!now.has(i.id)) drawItem(ctx, i, s.defs0, px, "#ff6b6b");
    ctx.setLineDash([]); ctx.globalAlpha = .8;
    const color = s.verdict.ok ? "#39d0ff" : s.verdict.clears ? "#ffd33d" : "#ff9b54";
    for (const i of s.doc.items) {
      if (i.kind === "part") { if (s.lib.size && s.lib.has(s.defs0.get(i.def)?.mirrorOf || i.def)) drawItem(ctx, i, s.defs, px, color); continue; }
      if (base.get(i.id) !== JSON.stringify(i)) drawItem(ctx, i, s.defs, px, color);
    }
    ctx.restore();
  }
  function clearPreview() { if (show) { show = null; host?.redraw(); } }
  function closePop({restoreFocus = false, instant = false} = {}) {
    if (pop) {
      const returnTo = popTrigger?.getClientRects().length ? popTrigger : host?.canvas?.();
      const card = pop;
      pop = popTrigger = null;
      const surface = globalThis.WaffleSurfaceMotion;
      if (surface) surface.popover(card, false, {instant, done:() => card.remove()});
      else card.remove();
      if (restoreFocus) returnTo?.focus({preventScroll: true});
    }
    clearPreview();
    document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", esc, true);
  }
  function outside(e) { if (pop && !pop.contains(e.target)) closePop(); }
  function esc(e) {
    if (e.key === "Escape" && pop && !e.defaultPrevented && !e.isComposing && !e.target.closest?.("dialog[open], [role=dialog]:not(.drc-fix-pop)")) {
      e.preventDefault(); e.stopPropagation(); closePop({restoreFocus: pop.contains(e.target)});
    }
  }
  // The fixes for a violation, best first, with their previews: {list, verdict, show}, or null when no fix applies.
  // show(f) previews f on the board and returns its verdict. Shared by the popover and the inspector.
  function plan(v) {
    const d = host.doc(); if (d?.kind !== "pcb" || !v) return null;
    const defs = host.defs(), rules = rulesOf(d), fixes = fixesFor(d, defs, rules, v, host.units?.());
    if (!fixes.length) return null;
    const current = WaffleProjectSession.capture(host, {document:true, revision:true});
    const verdicts = new Map();
    const verdict = f => { if (!verdicts.has(f)) verdicts.set(f, preview(d, defs, rules, v, f)); return verdicts.get(f); };
    // Best first: clears and introduces nothing, then clears, then the rest.
    const rank = f => { const x = verdict(f); return x.ok ? 0 : x.clears ? 1 : 2; };
    const sorted = fixes.map(f => [rank(f), f]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
    // Of the nudge variants keep the smallest that works.
    const list = sorted.filter((f, i) => !/^nudge-/.test(f.id) || !sorted.slice(0, i).some(g => /^nudge-/.test(g.id) && g.track === f.track && rank(g) <= rank(f)));
    const show_ = f => {
      const x = verdict(f);
      if (!current()) return x;
      show = {doc: x.doc, base: d, fix: f, verdict: x, defs: x.defs, defs0: defs, lib: x.lib};
      host.redraw();
      return x;
    };
    return {current, list, verdict, show: show_, run:f => current() && run(v, f)};
  }
  const stateOf = x => x.ok ? "ok" : x.clears ? "warn" : "bad";
  const remaining = x => x.remaining[0]?.actual != null ? Waffle.units.readout(x.remaining[0].actual, host.units?.()) : "unchanged";
  // Inline fix list for the Violation inspector: an element, or null when no fix applies.
  function panel(h, v) {
    host ||= h;
    closePop();
    const p = plan(v);
    if (!p) return null;
    const status = el("p", null, "drc-fix-status"); status.setAttribute("role", "status");
    const preview_ = f => {
      const x = p.show(f);
      status.textContent = (x.ok ? "Preview: clears the violation." : x.clears ? "Preview: clears it, but adds " + x.introduced.length + " other violation" + (x.introduced.length === 1 ? "" : "s") + "." : "Preview: would still violate (" + remaining(x) + ").") + " " + (f.detail || "");
      status.dataset.state = stateOf(x);
    };
    const box = el("div", null, "drc-fix-list");
    for (const f of p.list) {
      const x = p.verdict(f), b = el("button", null, "drc-fix-button ui-button"); b.type = "button";
      const tag = el("span", "Fix", "ui-badge"); tag.dataset.tone = "accent";
      b.append(tag, el("span", f.label), el("span", x.ok ? "✓" : x.clears ? "!" : "✕", "drc-fix-verdict"));
      b.dataset.state = stateOf(x);
      b.title = (x.ok ? "Clears the violation. " : x.clears ? "Clears it but adds other violations. " : "Does not clear it. ") + (f.detail || "");
      b.onpointerenter = b.onfocus = () => preview_(f);
      b.onclick = () => p.run(f);
      box.append(b);
    }
    const wrap = el("div", null, "drc-fix-panel");
    wrap.append(box, status, el("small", "Hover or focus a fix to preview it · click to apply (one undo step)", "drc-fix-note"));
    preview_(p.list[0]);
    return wrap;
  }
  // The popover (Messages "Fix" button, context menu, Altium-style click): opened only on an explicit click.
  // A library popover: the rule as its title, the measurement as a danger status line, one row per fix with its
  // verdict as the row's meta; the previewed fix is the selected row. Hover or focus previews, a click or Enter applies.
  let opening = 0;
  function offer(h, v, at) {
    host ||= h;
    const switching = !!pop;
    closePop({instant:true});
    const p = plan(v);
    if (!p) return false;
    const trigger = at?.trigger || (document.activeElement !== document.body ? document.activeElement : null), ticket = ++opening;
    const open = K => {
      if (ticket !== opening || !p.current()) return;
      const md = globalThis.WaffleDRCMarkers?.describe?.(v, host.units?.() || "mm");
      const choose = row => { for (const r of list.children) r.setAttribute("aria-selected", String(r === row)); };
      const rows = p.list.map(f => {
        const x = p.verdict(f), meta = el("span", null, "ui-row-meta");
        meta.append(K.dot(x.ok ? "success" : x.clears ? "warning" : "danger"), " " + (x.ok ? "Clears" : x.clears ? "Adds " + x.introduced.length : "Still fails"));
        const row = K.row({title: f.label, detail: f.detail || null, meta, selected: false});
        row.dataset.state = stateOf(x);
        row.title = (x.ok ? "Clears the violation. " : x.clears ? "Clears it but adds other violations. " : "Does not clear it (" + remaining(x) + "). ") + (f.detail || "");
        row.addEventListener("pointerenter", () => { p.show(f); choose(row); });
        row.addEventListener("focus", () => { p.show(f); choose(row); });
        row.addEventListener("click", () => { closePop({restoreFocus: true}); p.run(f); });
        return row;
      });
      const list = K.list(rows, {label: "Suggested fixes"});
      // describe() titles a marker "<rule name> · <rule kind>": the kind once when the rule has no name of its own.
      const [name, kind] = (md?.title || v.ruleName || v.type).split(" · ");
      pop = K.popover({title: kind && kind !== name ? name + " · " + kind : name, body: [K.statusLine(md?.measured || v.detail || "", {tone: "danger"}), list],
        status: document.documentElement.dataset.pointer === "touch" ? "Tap to apply (one undo step)" : "Hover to preview · click to apply (one undo step)", onClose: () => closePop({restoreFocus: true})});
      pop.classList.add("drc-fix-pop"); pop.setAttribute("aria-label", "Suggested fixes"); pop.removeAttribute("aria-labelledby");
      // Tab stays in the popover (its × and the fix list) until it closes: the library popover leaves it to the page.
      pop.addEventListener("keydown", e => {
        if (e.key !== "Tab" || e.defaultPrevented) return;
        const stops = [pop.querySelector(".ui-popover-head .ui-close"), list.querySelector('[tabindex="0"]')].filter(Boolean);
        const at = stops.indexOf(document.activeElement);
        e.preventDefault();
        stops[(at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length].focus();
      });
      popTrigger = trigger;
      document.body.append(pop);
      const placing = pop;
      globalThis.WaffleLayer.placed(placing, () => {
        const r = placing.getBoundingClientRect(), x = at?.x ?? innerWidth / 2, y = at?.y ?? innerHeight / 2;
        placing.style.left = Math.max(6, Math.min(x + 12, innerWidth - r.width - 6)) + "px"; placing.style.top = Math.max(6 + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0), Math.min(y + 12, innerHeight - r.height - 6)) + "px"; // below the title bar
      });
      p.show(p.list[0]); choose(rows[0]);
      rows[0].focus({preventScroll: true});
      document.addEventListener("pointerdown", outside, true); document.addEventListener("keydown", esc, true);
      globalThis.WaffleSurfaceMotion?.popover(pop, true, {instant:switching});
    };
    const K = globalThis.WaffleUIKit;
    if (K) open(K); else globalThis.WaffleLazy.need("WaffleUIKit").then(open);
    return true;
  }
  function run(v, f) {
    const d = host.doc(), project = host.project();
    closePop();
    try { if (host.edit(() => apply(d, project, f), undefined, touchedBy(d, f)) === false) return; } catch (e) { host.info(e.message); return; }
    // Re-check locally (online DRC) at once, then report.
    let r = null; try { r = globalThis.WaffleDRCView?.check?.(); } catch { r = null; }
    const still = (globalThis.WaffleDRCView?.violations?.(d.id) || []).some(x => x.type === v.type && (x.id === v.id || x.id === v.otherId) && (!v.at || !x.at || dist(x.at, v.at) < 1.5));
    host.info((still ? "Applied " : "Fixed: ") + f.label.charAt(0).toLowerCase() + f.label.slice(1) + (still ? " · the violation is still reported" : "") + (r?.ms != null ? " · local DRC " + r.ms.toFixed(1) + " ms" : "") + " · Undo reverts it");
    globalThis.WaffleNavCommon?.toast?.(still ? "Fix applied; still violating" : "Fixed · " + (v.ruleName || v.type), {kind: still ? "warn" : "ok"});
  }
  // Messages rows: a "Fix" button on DRC rows that have one.
  let observed = null;
  const NUMBERED = new WeakMap(); // a shown list -> its rows by number; it goes with the list, and so do the list's row elements
  function decorate() {
    const M = globalThis.WaffleMessages, tbody = document.querySelector(".msg-panel .msg-grid tbody");
    if (!M || !tbody) return;
    if (observed !== tbody) { observed = tbody; new MutationObserver(decorate).observe(tbody, {childList: true}); }
    // A row's number belongs to the view it is in (Problems numbers its own rows, not the Log's): look it up in the shown rows.
    const rows = [...tbody.querySelectorAll("tr[data-no]")].filter(tr => !tr.querySelector(".drc-fix-row"));
    if (!rows.length) return;
    const shown = M.shownRows();
    let byNo = NUMBERED.get(shown);
    if (!byNo) NUMBERED.set(shown, byNo = new Map(shown.map(m => [m.no, m])));
    for (const tr of rows) {
      const m = byNo.get(Number(tr.dataset.no));
      if (!m?.drc || !hasFix(m.drc)) continue;
      const b = el("button", "Fix", "drc-fix-row ui-button"); b.type = "button"; b.dataset.size = "sm"; b.title = "Suggested fix: " + LABEL[m.drc.type] + " (preview first)";
      b.setAttribute("aria-label", "Fix: " + LABEL[m.drc.type]);
      b.onclick = e => { e.stopPropagation(); const r = b.getBoundingClientRect(); globalThis.WaffleDRCMarkers?.zoom?.(host, m.drc); if (!offer(host, m.drc, {x: r.left, y: r.bottom, trigger: b})) host.info("No automatic fix applies to this violation."); };
      b.ondblclick = e => e.stopPropagation();
      tr.querySelector(".msg-col-text")?.append(b);
    }
  }
  function attach(h) {
    host = h;
    host.addRenderer(d => show && d === show.base ? {overlay} : null);
    host.on?.("document", closePop);
    host.on?.("change", () => { if (pop) closePop(); });
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    new MutationObserver(() => { if (document.querySelector(".msg-panel") && !observed) decorate(); }).observe(document.body, {childList: true});
    decorate();
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  // Context menu (context-menu.js): "Fix…" on a marker opens the same popover.
  let lastPointer = null;
  if (typeof window !== "undefined") window.addEventListener("contextmenu", e => { lastPointer = {x: e.clientX, y: e.clientY}; }, true);
  const fix = (h, v) => offer(h, v, lastPointer) || h?.info?.("No automatic fix applies to this violation.");
  return Object.freeze({fix, offer, panel, clearPreview, decorate, attach});
})();
