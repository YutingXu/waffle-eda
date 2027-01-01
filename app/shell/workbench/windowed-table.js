"use strict";
globalThis.WaffleWindowedTable = (() => {
  const el = WaffleNavCommon.el;
  // The BOM grid's approach (bom-ui.js paintRows): only rows in view (plus a margin)
  // exist; spacer rows keep the scroll height; the row height is measured once.
  // paint(tr, row, index) fills one <tr>. Returns {refresh(rows), scrollTo(i), rows()}.
  // With editable rows, paint also updates mounted rows and their controls in place. Otherwise the row whose cell is
  // being typed in (data-grid-editing) stays as it is while the table scrolls or is resized, and refresh() repaints it.
  return function windowed(scroller, tbody, columns, paint, {rowHeight = 22, overscan = 8, editable = false} = {}) {
    let rows = [], rowH = rowHeight, frame = 0, view = 0;
    const spacer = h => {const tr = el("tr", null, "nav-spacer"), td = el("td"); tr.setAttribute("aria-hidden", "true"); td.colSpan = columns(); td.style.height = h + "px"; tr.append(td); return tr;};
    function draw(refresh, measured) {
      view = scroller.clientHeight || 400;
      const top = Math.min(scroller.scrollTop, Math.max(0, rows.length * rowH - view));
      const first = Math.max(0, Math.floor(top / rowH) - overscan), last = Math.min(rows.length, Math.ceil((top + view) / rowH) + overscan);
      const indexes = Array.from({length: last - first}, (_, i) => first + i);
      const mounted = new Map();
      if (editable) for (const tr of tbody.children) if (tr.dataset.r != null) mounted.set(Number(tr.dataset.r), tr);
      const typing = editable ? document.activeElement : refresh ? null : tbody.querySelector("[data-grid-editing]");
      const held = typing?.closest("tr[data-r]");
      if (held?.parentNode === tbody) {
        const i = Number(held.dataset.r);
        mounted.set(i, held);
        if (i < first) indexes.unshift(i);
        else if (i >= last && i < rows.length) indexes.push(i);
      }
      const next = [];
      let from = 0;
      for (const i of indexes) {
        if (i > from) next.push(spacer((i - from) * rowH));
        const tr = mounted.get(i) || el("tr");
        if (!mounted.has(i)) tr.dataset.r = String(i);
        if (editable || tr !== held) paint(tr, rows[i], i);
        next.push(tr);
        from = i + 1;
      }
      if (from < rows.length) next.push(spacer((rows.length - from) * rowH));
      if (mounted.size) {
        // Keep focused inputs in the DOM even if scrolling takes them out of the window.
        const keep = new Set(next);
        for (const tr of [...tbody.children]) if (!keep.has(tr)) tr.remove();
        let here = tbody.firstChild;
        for (const tr of next) {
          if (tr === here) here = here.nextSibling;
          else tbody.insertBefore(tr, here);
        }
      } else tbody.replaceChildren(...next);
      // The row being typed in is taller for its field, so it says nothing about the others.
      const h = next.find(tr => tr.dataset.r != null && tr !== held)?.getBoundingClientRect().height;
      // Drawn again once at the measured height, never more: rows of unequal height would go on without end.
      if (h && !measured && Math.abs(h - rowH) > .5) {rowH = h; draw(refresh, true);}
    }
    function schedule() {
      if (frame) return;
      const raf = globalThis.requestAnimationFrame || (f => setTimeout(f, 16));
      frame = raf(() => {frame = 0; draw();});
    }
    scroller.addEventListener("scroll", schedule);
    // A click that repaints the rows takes the clicked cell away, and the browser may send no dblclick for a cell that
    // is gone: the cell now in its place gets one, unless the browser's own has come or a key already opened a field.
    let sent = 0;
    tbody.addEventListener("dblclick", e => {if (e.isTrusted) sent++;}, true);
    tbody.addEventListener("click", e => {
      const td = e.detail === 2 && e.target.closest("td"), r = td && td.parentNode.dataset.r, c = td && td.cellIndex, before = sent;
      if (r) setTimeout(() => {if (!td.isConnected && sent === before && !tbody.querySelector("[data-grid-editing]")) tbody.querySelector(`tr[data-r="${r}"]`)?.cells[c]?.dispatchEvent(new MouseEvent("dblclick", e));});
    });
    const observer = globalThis.ResizeObserver ? new ResizeObserver(() => {
      if ((scroller.clientHeight || 400) !== view) schedule();
    }) : null;
    observer?.observe(scroller);
    return {
      refresh(next) {if (next) rows = next; draw(true);},
      scrollTo(i) {
        const y = i * rowH, h = Math.max(0, scroller.clientHeight - (tbody.parentNode?.tHead?.getBoundingClientRect().height || 0) - rowH);
        if (y < scroller.scrollTop) scroller.scrollTop = y; else if (y > scroller.scrollTop + h) scroller.scrollTop = Math.max(0, y - h);
        draw(true);
      },
      rows: () => rows, rowHeight: () => rowH,
      dispose() {
        observer?.disconnect();
        scroller.removeEventListener("scroll", schedule);
        if (frame) (globalThis.cancelAnimationFrame || clearTimeout)(frame);
      }
    };
  };
})();
