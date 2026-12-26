"use strict";
// The Component classes tool surface (Design › Classes…, component-classes.css). The classes and their edits are
// component-classes.js (WaffleComponentClasses), which loads first; workers and the MCP server load only that file.
//   open(host) -> the tool
globalThis.WaffleComponentClassesUI = (() => {
  const {MAX_NAME, natural, validName, parts, list, names, store, set, add, removeMembers, remove, hasClassScopes, rename, memberInfo} = globalThis.WaffleComponentClasses;
  // ------------------------------------------------------------------ tool surface (Design → Classes…)
  // The stylesheet loads with the first panel (lazy.js loads scripts only for this module).
  function ensureCss() {
    if (typeof document === "undefined" || !document.head || document.querySelector?.('link[href="packages/pcb-editing/component-classes.css"]')) return;
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "packages/pcb-editing/component-classes.css"; document.head.append(l);
  }
  // What an edit of the classes dialog changes: fields of the board (its class store) and of the project
  // (a rule that names a renamed class). No object's content.
  const classFields = doc => [{doc, items: [], fields: true}, {fields: true}];
  const SOURCE = {user: "User", sheet: "Sheet", room: "Room", parameter: "Param"};
  const SOURCE_DESC = {user: "User class", sheet: "Generated from schematic sheet", room: "Generated from PCB room", parameter: "Generated from ComponentClass parameter"};
  function open(host) {
    ensureCss();
    const doc0 = host.doc();
    if (doc0?.kind !== "pcb") { host.info("Open a board layout to edit its component classes."); return null; }

    let closed = false, offs = [], paintFn = null, paintMapFn = null, disposeSearchQF = null, winFn = () => globalThis.window;

    return globalThis.WaffleShell.openTool({
      id: "component-classes",
      isCurrent: WaffleProjectSession.command(host, {live: true}).isCurrent,
      title: "Component classes",
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 820, h: 580},
      minSize: {w: 320, h: 300},
      rememberPosition: true,
      tearable: true,
      className: "ui-split-dialog cc-dialog",
      build(sctx) {
        const K = globalThis.WaffleUIKit;
        const tDoc = () => sctx.doc(), tWin = () => sctx.win();
        winFn = tWin;
        const cel = (tag, text, cls) => {
          const n = tDoc().createElement(tag);
          if (text != null) n.textContent = text;
          if (cls) n.className = cls;
          return n;
        };
        const cbtn = (text, click, variant = "secondary", size = null) => {
          const b = cel("button", text, "ui-button");
          b.dataset.variant = variant;
          if (size) b.dataset.size = size;
          b.type = "button";
          b.onclick = click;
          return b;
        };
        const body = cel("div", null, "ui-split-manager");
        const side = cel("div", null, "ui-manager-side");
        const sideList = K.list([], {label: "Component classes"});
        sideList.classList.add("ui-manager-side-list");
        const main = cel("div", null, "ui-manager-main");
        body.append(side, main);

        const status = K.statusLine(""), statusText = status.querySelector(".ui-status-text");
        const rulesBtn = cbtn("Design rules…", () => { sctx.close(); host.act?.("rules"); });
        const footFrag = tDoc().createDocumentFragment ? tDoc().createDocumentFragment() : cel("div");
        const footStart = cel("div", null, "ui-split-foot-start"); footStart.append(rulesBtn, status);
        footFrag.append(footStart);

        let current = null, activeClass = null, selectedRef = null, filterQuery = "", pickerOpen = false;
        let mapCanvas = null;
        const say = t => { statusText.textContent = t || ""; };
        const safe = fn => (...a) => { try { say(""); fn(...a); } catch (e) { say(e.message); } };
        const rowOf = c => [...sideList.children].find(r => r._class === c);
        // Why a user class cannot take a name: only another user class blocks it, as rename() itself decides (a class
        // generated from a sheet, room or parameter may share it); a new class may not share any class's name.
        const refusal = (name, from) => !validName(name) ? "Give a class name of 1 to " + MAX_NAME + " characters, without quotes."
          : name === from ? "" : (from == null ? names(host.doc(), host.project()).includes(name) : Object.hasOwn(store(host.doc()), name)) ? "A class named " + name + " already exists." : "";

        // The + names a new user class in place; it holds the components selected on the board.
        async function create() {
          const taken = new Set(names(host.doc(), host.project()));
          let n = 1; while (taken.has("Class " + n)) n++;
          const row = K.row({title: ""});
          sideList.append(row);
          const name = await K.nameRow(row, {value: "Class " + n, label: "New class name", validate: v => refusal(v)});
          row.remove();
          if (!name) { plus.focus(); return; }
          safe(() => {
            const sel = new Set(host.selection()), refs = parts(host.doc()).filter(p => sel.has(p.id)).map(p => p.ref);
            Waffle.editOrThrow(host, () => set(host.doc(), name, refs), undefined, classFields(host.doc()));
            current = {name, source: "user"}; pickerOpen = !refs.length; paint(true);
            say(refs.length ? "Created " + name + " with " + WaffleI18n.plural(refs.length, "selected component") + "." : "Created " + name + ". Add components below.");
          })();
        }
        const plus = K.iconButton("plus", "New class", {size: "sm", run: create});
        side.append(K.section("Classes", {quiet: true, actions: [plus]}, sideList));

        // Rename a user class in place, on its row.
        async function renameClass(c) {
          const row = rowOf(c);
          if (!row) return;
          const value = await K.nameRow(row, {label: "Class name", validate: v => refusal(v, c.name)});
          if (!value || value === c.name) return;
          const doc = host.doc(), project = host.project();
          const commit = safe(() => {
            if (closed || host.doc() !== doc || host.project() !== project) return;
            Waffle.editOrThrow(host, () => rename(doc, c.name, value, project), undefined, classFields(host.doc()));
            current = {name: value, source: "user"};
            paint(true);
          });
          if (hasClassScopes(project) && (!globalThis.WaffleProjectRules || !globalThis.WaffleDesignQuery) && globalThis.WaffleLazy)
            globalThis.WaffleLazy.need("WaffleRules").then(commit).catch(e => say(e.message));
          else commit();
        }
        const deleteClass = c => safe(() => { Waffle.editOrThrow(host, () => remove(host.doc(), c.name), undefined, classFields(host.doc())); current = null; paint(); })();
        const copyClass = c => safe(() => {
          let name = c.name + " copy", n = 2; const taken = new Set(names(host.doc(), host.project()));
          while (taken.has(name)) name = c.name + " copy " + n++;
          Waffle.editOrThrow(host, () => set(host.doc(), name, c.members), undefined, classFields(host.doc())); current = {name, source: "user"}; paint();
        })();
        const selectOnPcb = c => {
          const refs = new Set(c.members);
          const ids = parts(host.doc()).filter(p => refs.has(p.ref)).map(p => p.id);
          host.select(ids);
          say(ids.length + " component" + (ids.length === 1 ? "" : "s") + " selected on PCB.");
        };

        const partInfoMap = () => memberInfo(host.doc(), host.defs?.());

        function paintMap() {
          if (closed || !mapCanvas || !mapCanvas.isConnected || mapCanvas.clientWidth === 0) return;
          const board = host.doc(), defs = host.defs?.();
          if (!board || board.kind !== "pcb") return;
          // The stylesheet sets the height (shorter when the tool is narrow): draw at that size.
          const W = Math.max(320, Math.round(mapCanvas.clientWidth || 540)), H = Math.max(72, Math.round(mapCanvas.clientHeight || 118)), dpr = Math.min(2, tWin()?.devicePixelRatio || globalThis.devicePixelRatio || 1);
          if (mapCanvas.width !== Math.round(W * dpr) || mapCanvas.height !== Math.round(H * dpr)) {
            mapCanvas.width = Math.round(W * dpr); mapCanvas.height = Math.round(H * dpr);
          }
          const g = mapCanvas.getContext("2d");
          if (!g) return;
          g.save();
          g.setTransform(dpr, 0, 0, dpr, 0, 0);
          g.fillStyle = "#15191f";
          g.fillRect(0, 0, W, H);

          const boardParts = parts(board), memberSet = new Set(activeClass?.members || []);
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          const grow = (x, y, r = 0) => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            if (x - r < minX) minX = x - r; if (y - r < minY) minY = y - r;
            if (x + r > maxX) maxX = x + r; if (y + r > maxY) maxY = y + r;
          };
          for (const pt of board.outline || []) grow(pt[0], pt[1], 1);
          for (const p of boardParts) grow(p.x, p.y, 2);
          if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 50; maxY = 25; }
          const bw = Math.max(4, maxX - minX), bh = Math.max(4, maxY - minY);
          const scale = Math.min((W - 28) / bw, (H - 22) / bh);
          const ox = (W - bw * scale) / 2 - minX * scale, oy = (H - bh * scale) / 2 - minY * scale;

          g.save();
          g.translate(ox, oy); g.scale(scale, scale);
          const px = 1 / scale;

          if (board.outline?.length >= 3) {
            g.beginPath();
            board.outline.forEach((pt, i) => i ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1]));
            g.closePath();
            g.fillStyle = "#1c232c"; g.fill();
            g.strokeStyle = "#475569"; g.lineWidth = 1.1 * px; g.stroke();
          }
          g.strokeStyle = "rgba(148,163,184,0.22)"; g.lineWidth = 1.2 * px; g.lineCap = "round"; g.lineJoin = "round";
          for (const it of board.items || []) {
            if (it.kind !== "track") continue;
            const pts = Array.isArray(it.points) && it.points.length >= 2 ? it.points
              : (Number.isFinite(it.x1) && Number.isFinite(it.x2) ? [[it.x1, it.y1], [it.x2, it.y2]] : null);
            if (!pts) continue;
            g.beginPath();
            pts.forEach((pt, i) => i ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1]));
            g.stroke();
          }
          for (const p of boardParts) {
            const fp = Waffle.placedFootprint(defs, p);
            const rot = (p.rot || 0) * Math.PI / 180, c = Math.cos(rot), s = Math.sin(rot);
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (const pad of fp?.pads || []) {
              const wx = p.x + pad.x * c - pad.y * s, wy = p.y + pad.x * s + pad.y * c;
              const rw = +(pad.w || pad.size || 0.8) / 2, rh = +(pad.h || pad.size || 0.8) / 2;
              if (wx - rw < x0) x0 = wx - rw; if (wy - rh < y0) y0 = wy - rh;
              if (wx + rw > x1) x1 = wx + rw; if (wy + rh > y1) y1 = wy + rh;
            }
            if (!Number.isFinite(x0)) { x0 = p.x - 1.2; y0 = p.y - 1.2; x1 = p.x + 1.2; y1 = p.y + 1.2; }
            const w = Math.max(x1 - x0 + 0.8, 12 * px), h = Math.max(y1 - y0 + 0.8, 10 * px);
            const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
            const inCls = memberSet.has(p.ref), isSel = p.ref === selectedRef;
            g.fillStyle = inCls ? (isSel ? "rgba(59,130,246,0.44)" : "rgba(59,130,246,0.26)") : "rgba(148,163,184,0.08)";
            g.strokeStyle = inCls ? (isSel ? "#93c5fd" : "#60a5fa") : "rgba(148,163,184,0.28)";
            g.lineWidth = (inCls ? (isSel ? 2.1 : 1.5) : 0.9) * px;
            g.fillRect(cx - w / 2, cy - h / 2, w, h);
            g.strokeRect(cx - w / 2, cy - h / 2, w, h);
            if (p.ref) {
              g.fillStyle = inCls ? "#eff6ff" : "rgba(148,163,184,0.48)";
              g.font = `${inCls ? 700 : 500} ${9 * px}px ui-monospace, Menlo, monospace`;
              g.textAlign = "center"; g.textBaseline = "middle";
              g.fillText(p.ref, cx, cy);
            }
          }
          g.restore();

          const lbl = memberSet.size + " of " + WaffleI18n.plural(boardParts.length, "part") + " highlighted";
          g.font = "500 9.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
          const lw = g.measureText(lbl).width + 24;
          g.fillStyle = "rgba(15,20,27,0.88)";
          g.beginPath(); g.roundRect(W - lw - 10, H - 24, lw, 17, 4); g.fill();
          g.strokeStyle = "rgba(96,165,250,0.38)"; g.lineWidth = 1; g.stroke();
          g.fillStyle = "rgba(59,130,246,0.45)"; g.fillRect(W - lw - 2, H - 18.5, 8, 6);
          g.strokeStyle = "#60a5fa"; g.strokeRect(W - lw - 2, H - 18.5, 8, 6);
          g.fillStyle = "#dbeafe"; g.textAlign = "left"; g.textBaseline = "middle";
          g.fillText(lbl, W - lw + 10, H - 15.2);
          g.restore();
        }
        paintMapFn = paintMap;

        // focusRow: the class's row takes the focus (after it was created or renamed).
        function paint(focusRow) {
          const board = host.doc();
          if (!closed && board?.kind === "pcb") K.redraw(body, () => show(board, focusRow), () => [[board.id, current?.source, current?.name].join(), host.project(), board]);
        }
        function show(board, focusRow) {
          const rows = list(board, host.project()), boardParts = parts(board);
          say(rows.length + " class" + (rows.length === 1 ? "" : "es") + " · " + boardParts.length + " part" + (boardParts.length === 1 ? "" : "s"));
          const hadSideFocus = focusRow || sideList.contains(tDoc().activeElement);
          if (current && !rows.some(r => r.name === current.name && r.source === current.source)) current = null;
          current = current || rows[0] || null;
          activeClass = rows.find(r => r.name === current?.name && r.source === current?.source) || null;
          sideList.replaceChildren(...rows.map(c => {
            const user = c.source === "user", meta = cel("span", null, "ui-row-meta");
            meta.append(K.badge(SOURCE[c.source] || c.source, user ? "accent" : undefined), " " + c.members.length);
            const row = K.row({title: c.name, meta, selected: activeClass === c,
              menu: () => user ? [{label: "Rename…", run: () => renameClass(c)}, "-", {label: "Delete", run: () => deleteClass(c)}] : [{label: "Copy as user class", run: () => copyClass(c)}]});
            row._class = c;
            row.addEventListener("click", () => { if ("editing" in row.dataset) return; current = c; selectedRef = null; pickerOpen = false; paint(); });
            return row;
          }));
          // The list's tab stop and Enter are the library's; ↑/↓, Home and End choose the class itself (selection follows
          // the focus, as on main), so they are handled here and the library leaves them.
          sideList.onkeydown = e => {
            const step = {ArrowDown: 1, ArrowUp: -1}[e.key];
            const edge = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : -1;
            if (!step && edge < 0 || !rows.length) return;
            e.preventDefault();
            const idx = rows.indexOf(activeClass);
            const next = edge >= 0 ? edge : Math.max(0, Math.min(rows.length - 1, idx + step));
            if (rows[next]) { current = rows[next]; selectedRef = null; pickerOpen = false; paint(true); }
          };
          if (hadSideFocus) sideList.querySelector('[aria-selected="true"]')?.focus({preventScroll: true});
          if (!rows.length) sideList.append(K.empty({text: "No classes yet. Press + to create a user class."}));
          paintMain(activeClass);
        }
        paintFn = paint;

        function paintMain(c) {
          disposeSearchQF?.(); disposeSearchQF = null;
          main.replaceChildren();
          mapCanvas = null;
          if (!c) {
            main.append(K.empty({title: "No component class selected", text: "Select a class on the left or create a new user class.", centred: true}));
            return;
          }
          const user = c.source === "user", infoMap = partInfoMap(), memberSet = new Set(c.members);

          // Detail bar: the class's name over its query identifier, and the commands on it.
          const bar = cel("div", null, "ui-manager-bar");
          const name = cel("div", null, "cc-bar-title");
          name.append(cel("h3", c.name, "ui-section-title"), cel("code", "InComponentClass('" + c.name + "')", "ui-code"));
          const selectBtn = cbtn(c.members.length ? "Select " + c.members.length + " on PCB" : "Select on PCB", () => selectOnPcb(c), "quiet", "sm");
          selectBtn.disabled = !c.members.length;
          const barActs = cel("div", null, "ui-section-actions");
          barActs.append(selectBtn, ...(user ? [cbtn("Rename…", () => renameClass(c), "quiet", "sm"), cbtn("Delete", () => deleteClass(c), "quiet", "sm")]
            : [cbtn("Copy as user class", () => copyClass(c), "quiet", "sm")]));
          bar.append(name, barActs);

          // Live PCB mini-map band
          const mapBand = cel("div", null, "cc-map-band");
          const cadWell = cel("div", null, "ui-cad-well");
          mapCanvas = cel("canvas", null, "cc-canvas");
          mapCanvas.setAttribute("role", "img");
          mapCanvas.setAttribute("aria-label", WaffleI18n.plural(c.members.length, "highlighted component") + " on PCB");
          cadWell.append(mapCanvas); mapBand.append(cadWell);

          // Filter and add toolbar
          const toolBar = cel("div", null, "ui-manager-bar cc-filter-bar");
          const searchIn = cel("input", null, "ui-field");
          searchIn.type = "search"; searchIn.value = filterQuery;
          searchIn.placeholder = "Filter components";
          searchIn.setAttribute("aria-label", "Filter class members");
          const searchWrap = globalThis.WaffleUI?.searchField ? WaffleUI.searchField(searchIn, {cls: "cc-search"}) : searchIn;
          toolBar.append(searchWrap);
          if (user) {
            // Adding is a mode: Add components… opens the board's other components, Stop adding ends it.
            const addBtn = cbtn(pickerOpen ? "Stop adding" : "Add components…", () => { pickerOpen = !pickerOpen; paintMain(c); });
            const addSelBtn = cbtn("Add selected", safe(() => {
              const sel = new Set(host.selection()), refs = parts(host.doc()).filter(p => sel.has(p.id)).map(p => p.ref);
              if (!refs.length) throw Error("Select components on the board first.");
              host.edit(() => add(host.doc(), c.name, refs), undefined, classFields(host.doc())); paint();
            }), pickerOpen ? "primary" : "secondary");
            const acts = cel("div", null, "cc-add"); acts.append(addBtn, addSelBtn);
            toolBar.append(acts);
          } else {
            toolBar.append(cel("span", (SOURCE_DESC[c.source] || "Generated class") + " · read-only", "ui-split-meta"));
          }

          // The board's other components, while adding (user classes)
          let picker = null;
          if (user && pickerOpen) {
            const nonMembers = [...infoMap.keys()].filter(ref => !memberSet.has(ref)).sort(natural);
            const plist = K.chips([], "Components on the board");
            const fillPicker = () => {
              plist.replaceChildren();
              const rawQ = filterQuery.trim(), q = rawQ.toLowerCase();
              const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, host.project?.(), host.doc?.(), {defs: host.defs?.(), revision: host.revision?.(), domain: "parts"}) : null;
              const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
              const shown = nonMembers.filter(ref => {
                if (!q) return true;
                const info = infoMap.get(ref);
                if (useQuery) return qf.matchesPart(info?.part || ref);
                return (ref + " " + (info?.val || "") + " " + (info?.fp || "")).toLowerCase().includes(q);
              });
              if (!shown.length) {
                plist.append(K.empty({text: nonMembers.length ? "No non-member components match the filter." : "Every board component is already in this class."}));
                return;
              }
              for (const ref of shown.slice(0, 60)) {
                const info = infoMap.get(ref);
                const chip = cbtn(ref + (info?.val && info.val !== "—" ? " · " + info.val : ""), safe(() => {
                  host.edit(() => add(host.doc(), c.name, [ref]), undefined, classFields(host.doc())); selectedRef = ref; paint();
                }), "secondary", "sm");
                chip.title = "Add " + ref;
                plist.append(chip);
              }
            };
            fillPicker();
            // A section after the manager bar: the library puts it on the bar's 16 px edge, 12 px under the band above.
            picker = K.section("Add components from board", {actions: [cel("span", nonMembers.length + " available", "ui-split-meta")]}, plist);
            picker.classList.add("cc-picker");
            searchIn._fillPicker = fillPicker;
          }

          // Flush member table
          const wrap = cel("div", null, "ui-manager-table-wrap");
          const renderTable = () => {
            wrap.replaceChildren();
            const rawQ = filterQuery.trim(), q = rawQ.toLowerCase();
            const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, host.project?.(), host.doc?.(), {defs: host.defs?.(), revision: host.revision?.(), domain: "parts"}) : null;
            const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
            const shown = c.members.filter(ref => {
              if (!q) return true;
              const info = infoMap.get(ref);
              if (useQuery) return qf.matchesPart(info?.part || ref);
              return (ref + " " + (info?.val || "") + " " + (info?.fp || "") + " " + (info?.layer || "")).toLowerCase().includes(q);
            });
            if (!shown.length) {
              wrap.append(K.empty({title: c.members.length ? "No matching components" : "No components in this class",
                text: c.members.length ? "Try clearing the filter." : (user ? "Use Add components… or select parts on the PCB and click Add selected." : "No members generated for this class.")}));
              return;
            }
            const tbl = cel("table", null, "ui-table"); tbl.dataset.flush = "";
            WaffleUI.labelBy(name.firstElementChild, tbl);
            const thead = cel("thead"), htr = cel("tr");
            const cols = user ? ["Designator", "Value", "Footprint", "Layer", ""] : ["Designator", "Value", "Footprint", "Layer"];
            for (const h of cols) htr.append(cel("th", h));
            thead.append(htr); tbl.append(thead);
            const tbody = cel("tbody");
            for (const ref of shown) {
              const info = infoMap.get(ref) || {val: "—", fp: "—", layer: "—"};
              const tr = cel("tr");
              if (ref === selectedRef) tr.setAttribute("aria-selected", "true");
              tr.onclick = e => {
                if (e.target.closest("button")) return;
                selectedRef = ref;
                for (const row of tbody.children) row.setAttribute("aria-selected", String(row === tr));
                if (info.part) { host.select([info.part.id]); host.redraw?.(); }
                paintMap();
              };
              tr.append(cel("td", ref), cel("td", info.val), cel("td", info.fp), cel("td", info.layer));
              if (user) {
                const actTd = cel("td"), acts = cel("span", null, "ui-row-actions"); acts.dataset.reveal = "";
                acts.append(K.iconButton("delete", "Remove " + ref + " from the class", {size: "sm", run: safe(() => { host.edit(() => removeMembers(host.doc(), c.name, [ref]), undefined, classFields(host.doc())); if (selectedRef === ref) selectedRef = null; paint(); })}));
                actTd.append(acts);
                tr.append(actTd);
              }
              tbody.append(tr);
            }
            tbl.append(tbody); wrap.append(tbl);
          };
          searchIn.oninput = () => { filterQuery = searchIn.value; renderTable(); searchIn._fillPicker?.(); };
          disposeSearchQF = globalThis.WaffleLazy?.queryFilter?.(searchIn, {domain: "parts", project: () => host.project?.(), doc: () => host.doc?.(), onReady: () => { renderTable(); searchIn._fillPicker?.(); }, onAccept: () => { filterQuery = searchIn.value; renderTable(); searchIn._fillPicker?.(); }});
          renderTable();

          main.append(bar, mapBand, toolBar);
          if (picker) main.append(picker);
          main.append(wrap);
          paintMap();
          (tWin()?.requestAnimationFrame || globalThis.requestAnimationFrame)?.(() => { if (!closed) paintMap(); });
        }

        const onUpdate = () => { if (!closed && host.doc()?.kind === "pcb") paint(); };
        offs = [
          host.on?.("change", onUpdate),
          host.on?.("replace", onUpdate),
          host.on?.("document", onUpdate)
        ];
        paint();
        return {content: body, footer: footFrag};
      },
      onReuse() {
        paintFn?.();
      },
      onHostChange() {
        const raf = winFn()?.requestAnimationFrame || globalThis.requestAnimationFrame;
        raf?.(() => { if (!closed) paintMapFn?.(); });
      },
      onResize() {
        const raf = winFn()?.requestAnimationFrame || globalThis.requestAnimationFrame;
        raf?.(() => { if (!closed) paintMapFn?.(); });
      },
      onClose() {
        closed = true;
        disposeSearchQF?.(); disposeSearchQF = null;
        offs.forEach(f => f?.());
        offs = [];
        paintFn = null;
        paintMapFn = null;
        host.redraw?.();
      }
    });
  }

  // ------------------------------------------------------------------ install
  let installed = false;
  function install(host) {
    host.registerAction("component-classes", () => open(host));
    if (installed) return;
    installed = true;
    globalThis.WaffleNavCommon?.menuItem?.("design", "component-classes", "Classes…", {after: "constraints", scope: "pcb"});
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once: true});

  return Object.freeze({open, install});
})();
