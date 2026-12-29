"use strict";
// The visual three-way merge (Project › Git › Resolve merge conflicts…, Merge three files…; lazy).
// WaffleMerge3 merges Base, Ours and Theirs object by object; this view lists
// what merged by itself and each true conflict (one object changed on both sides). Per conflict:
// Take ours, Take theirs or Keep both, with the three versions overlaid on a small drawing and field
// by field, and Compare on the full canvas (the visual diff, Base → Ours and Base → Theirs).
// The result is checked live (board DRC and schematic ERC against Ours). Nothing is written until the
// user applies the result to the editor and saves it with File › Save; marking the file resolved
// (git add) stays the user's own Git step.
//
//   WaffleMergeUI.openFromGit(host)          Base/Ours/Theirs from the index stages of a conflicted merge
//   WaffleMergeUI.openFiles(host)            three .waffle files chosen by the user (also in the browser)
//   WaffleMergeUI.open(host, {base, ours, theirs, labels})
globalThis.WaffleMergeUI = (() => {
  const G = globalThis, M = () => G.WaffleMerge3;
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  // A conflict's state badge: open in warning, then the side it took.
  const MG_TONES = {open: "warning", ours: "accent", theirs: "info", both: "success"};
  const SVG = "http://www.w3.org/2000/svg";
  const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const show = v => v === undefined ? "—" : typeof v === "number" ? String(Number(v.toPrecision(8))) : typeof v === "string" ? (v.length > 48 ? v.slice(0, 45) + "…" : v) :
    (t => t.length > 48 ? (Array.isArray(v) ? WaffleI18n.plural(v.length, "entry", "entries") : "{…}") : t)(JSON.stringify(v));
  const STATUS = {"modified-both": "Changed on both sides", "deleted-ours": "Deleted in ours, changed in theirs", "deleted-theirs": "Changed in ours, deleted in theirs", "added-both": "Added differently on both sides"};

  // ------------------------------------------------------------------ the drawing (overlay of three versions)
  function pointsOf(o) {
    if (!isObj(o)) return [];
    if (Array.isArray(o.points)) return o.points.filter(p => Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite));
    if (Number.isFinite(o.x) && Number.isFinite(o.y)) return [[o.x, o.y]];
    return [];
  }
  function sketch(c) {
    const sides = [["base", c.base], ["ours", c.sides?.ours ?? c.ours], ["theirs", c.sides?.theirs ?? c.theirs]].filter(([, v]) => pointsOf(v).length);
    if (!sides.length) return null;
    const all = sides.flatMap(([, v]) => pointsOf(v));
    let [x0, y0, x1, y1] = [Math.min(...all.map(p => p[0])), Math.min(...all.map(p => p[1])), Math.max(...all.map(p => p[0])), Math.max(...all.map(p => p[1]))];
    const span = Math.max(x1 - x0, y1 - y0, 4), pad = span * .3;
    x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
    // A 4:3 view, centred.
    const w = Math.max(x1 - x0, (y1 - y0) * 4 / 3), h = w * 3 / 4, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    [x0, x1, y0, y1] = [cx - w / 2, cx + w / 2, cy - h / 2, cy + h / 2];
    const s = document.createElementNS(SVG, "svg");
    s.setAttribute("viewBox", [x0, y0, x1 - x0, y1 - y0].join(" ")); s.setAttribute("class", "mg-sketch"); s.setAttribute("role", "img");
    s.setAttribute("aria-label", "Base, ours and theirs overlaid: " + sides.map(([k, v]) => k + " at " + pointsOf(v)[0].map(n => n.toFixed(2)).join(", ")).join("; "));
    const r = Math.max(x1 - x0, y1 - y0) / 40;
    // The base last: its dashed line shows on the wider lines of the two sides.
    for (const [side, v] of sides.reverse()) {
      const pts = pointsOf(v), g = document.createElementNS(SVG, "g");
      g.setAttribute("class", "mg-" + side);
      if (pts.length > 1) {
        const p = document.createElementNS(SVG, "polyline");
        p.setAttribute("points", pts.map(q => q.join(",")).join(" ")); p.setAttribute("stroke-width", String(Math.max(v.width || 0, r / 2)));
        g.append(p);
      } else {
        const dot = document.createElementNS(SVG, "circle");
        dot.setAttribute("cx", String(pts[0][0])); dot.setAttribute("cy", String(pts[0][1])); dot.setAttribute("r", String(r * (side === "base" ? 1.6 : 1.1)));
        g.append(dot);
        const t = document.createElementNS(SVG, "text");
        const dy = side === "ours" ? -r * 2 : side === "theirs" ? r * 3.6 : r * 5.2;
        t.setAttribute("x", String(pts[0][0])); t.setAttribute("y", String(pts[0][1] + dy)); t.setAttribute("font-size", String(r * 2.2)); t.setAttribute("text-anchor", "middle");
        t.textContent = side[0].toUpperCase() + side.slice(1); g.append(t);
      }
      s.append(g);
    }
    return s;
  }

  // ------------------------------------------------------------------ live checks
  // A page checks merged boards in the board worker and never on the editor thread; headless callers run in-process.
  const hosted = () => typeof window !== "undefined" && !!window.document;
  async function checks(project, {still = () => true, session, skipDrc = false} = {}) {
    const L = G.WaffleLazy, out = {drc: null, erc: null, drcError: null};
    const boards = project.documents.filter(d => d.kind === "pcb");
    const page = hosted(), runDrc = boards.length > 0 && !skipDrc;
    const needed = ["WaffleRules", "WaffleERC"];
    if (runDrc && !page) needed.push("WaffleConnectivity");
    try {
      if (L) await L.need(needed);
      if (L && page && runDrc && !G.WaffleLivePourClient) await L.need("WaffleLivePourClient");
      if (!still()) return null;
      // The optional modules the boards' rules are checked with (WaffleRules.modulesFor).
      if (runDrc && !page) {
        const rules = boards.flatMap(doc => G.WaffleRules?.modulesFor?.(G.WaffleRules.stored(doc, project) || G.WaffleRules.defaults()) || []);
        if (L && rules.length) await L.need([...new Set(rules)]);
      }
    } catch (e) { if (runDrc) out.drcError = e?.message || String(e); return out; }
    if (!still()) return null;
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    try {
      if (skipDrc) {
        out.drc = null;
      } else if (page && boards.length) {
        let n = 0;
        for (const doc of boards) {
          const checked = await G.WaffleLivePourClient.check(doc, defs, project, still, {operation: "report", limit: 1000}, session);
          if (!still()) return null;
          if (!checked?.result) throw Error("The design rule check was cancelled.");
          n += (checked.result.violations || []).length;
        }
        out.drc = n;
      } else if (!boards.length) {
        out.drc = 0;
      } else if (G.WaffleRules?.drc) {
        let n = 0;
        for (const doc of boards) {
          const rules = G.WaffleRules.stored(doc, project) || G.WaffleRules.defaults();
          n += (G.WaffleRules.checkBoard(doc, defs, rules, {limit: 1000, project}).violations || []).length;
          await new Promise(r => setTimeout(r, 0));
          if (!still()) return null;
        }
        out.drc = n;
      }
    } catch (e) {
      if (e?.cancelled || !still()) return null;
      out.drc = null;
      out.drcError = e?.message || String(e);
    }
    if (!still()) return null;
    try {
      if (G.WaffleERC && project.documents.some(d => d.kind === "schematic")) {
        const r = await G.WaffleERC.runAsync(project);
        if (!still()) return null;
        out.erc = r.counts.Error + r.counts.Fatal;
      }
    } catch { out.erc = null; }
    return out;
  }

  // ------------------------------------------------------------------ the view
  const NOUNS = {library: "Library part"};
  const noun = c => NOUNS[c.noun] || (c.noun ? c.noun[0].toUpperCase() + c.noun.slice(1) : "");
  // A field's caption and its values with their unit (lengths in the project's, angles in degrees).
  const ANGLES = new Set(["angle", "rotation"]);
  const valueOf = (k, v, unit) => typeof v !== "number" ? show(v) : G.Waffle.units.isLength(k) ? G.Waffle.units.format(v, unit) : show(v) + (ANGLES.has(k) ? "°" : "");
  async function open(host, o, current = o.active || G.WaffleProjectSession.capture(host, {revision:true})) {
    const K = G.WaffleUIKit || await G.WaffleLazy.need("WaffleUIKit");
    // Field captions as Compare shows them.
    const {fieldLabel} = G.WaffleDiffModel || await G.WaffleLazy.need("WaffleDiffModel");
    if (!G.WaffleRigidFlex && [o.base, o.ours, o.theirs].some(p => p.documents?.some(d => M().flexStack(d.stackup)))) await G.WaffleLazy.need("WaffleRigidFlex");
    if (!current()) return null;
    const result = M().merge(o.base, o.ours, o.theirs, {nativeConflicts:o.nativeConflicts});
    const labels = {base: "Base", ours: "Ours", theirs: "Theirs", ...(o.labels || {})};
    const choices = {};
    const conflictCount = result.conflicts.length;
    // When every conflict is of one kind the section says it once; otherwise each row says its own.
    const kinds = new Set(result.conflicts.map(c => c.status)), oneKind = kinds.size === 1 ? STATUS[[...kinds][0]] : null;
    // The conflicts with all ours and all theirs on their heading, and the note that is true of every one of them.
    const conflictList = K.list([], {label: "Conflicts"});
    conflictList.classList.add("ui-manager-side-list");
    conflictList.tabIndex = 0;
    const all = side => K.button("All " + side, {variant: "quiet", size: "sm", run: () => { for (const c of result.conflicts) choices[c.id] = side; repaint(); }});
    const conflicts = K.section("Conflicts", {quiet: true, actions: conflictCount ? [all("ours"), all("theirs")] : [],
      note: oneKind && (kinds.has("modified-both") ? "Each was changed on both sides." : oneKind + ".")}, conflictList);
    const renames = Object.entries({...result.renames.ours, ...result.renames.theirs}), renum = result.renumbered || [];
    if (renames.length) conflicts.querySelector(".ui-section-head").after(el("p", "Net renames carried into the other side's new objects: " + renames.map(([a, b]) => a + " → " + b).join(", "), "ui-section-note"));
    if (renum.length) conflicts.querySelector(".ui-section-head").after(el("p", "Both sides added the same designator or name; theirs renumbered: " + renum.slice(0, 12).map(r => r.from + " → " + r.to).join(", ") + (renum.length > 12 ? " …" : ""), "ui-section-note"));
    const merged = result.changes.slice(0, 400).map(c => K.row({title: c.label, detail: [c.status, c.docName].filter(Boolean).join(" · "),
      meta: c.side === "both" ? "Both" : c.side === "ours" ? "Ours" : "Theirs"}));
    if (result.changes.length > 400) merged.push(K.row({title: "… and " + (result.changes.length - 400) + " more"}));
    const mergedList = K.list(merged, {label: "Merged by themselves"});
    mergedList.classList.add("ui-manager-side-list");
    const auto = K.section("Merged by themselves", {count: result.changes.length, collapsible: true, open: false}, mergedList);
    auto.classList.add("mg-auto");
    const side = el("div", null, "ui-manager-side"), detail = el("section", null, "ui-manager-main ui-manager-detail mg-detail");
    side.append(conflicts, auto);
    const split = el("div", null, "ui-split-manager");
    split.append(side, detail);
    let selected = conflictCount ? 0 : -1, checkTimer = 0, checkTicket = 0, baseline = null;
    const drcSession = {};
    const copyIds = new Map();
    const resolved = () => M().resolve(result, choices, copyIds);
    const apply = {label: "Apply to editor", role: "primary", default: false, title: "Put the merged design in the editor; File › Save project writes it", run: () => applyResult().then(() => false)};
    const compareResult = async () => {
      try { await G.WaffleGit.compare({project: o.ours, label: labels.ours}, {project: resolved(), label: "Merge result"}, {active:current}); } catch (e) { host.info(e.message); }
      return false;
    };
    const d = G.WaffleShell.dialog({title: (conflictCount ? "Resolve merge conflicts" : "Merge result") + " · " + (o.merging || labels.theirs + " into " + labels.ours),
      size: "large", height: 560, className: "mg-dialog", meta: conflictCount + (conflictCount === 1 ? " conflict" : " conflicts") + " · " + result.stats.changes + " merged by themselves",
      body: [split], actions: [{label: "Compare result with ours", role: "utility", run: compareResult}, {label: "Cancel", role: "dismiss"}, apply],
      initialFocus: d => conflictCount ? conflictList : d.querySelector(".ui-split-foot-end button")});
    d.addEventListener("close", () => { clearTimeout(checkTimer); checkTicket++; drcSession.worker?.close(); }, {once: true});
    const status = text => d.update({status: text});
    const badge = c => { const v = choices[c.id]; return K.badge(v ? ({ours: "Ours", theirs: "Theirs", both: "Both"})[v] : "Unresolved", MG_TONES[v || "open"]); };
    function paintList() {
      if (!conflictCount) { conflictList.replaceChildren(K.empty({text: "No conflicts: every change merged by itself."})); return; }
      conflictList.replaceChildren(...result.conflicts.map((c, i) => {
        const r = K.row({title: c.name, detail: [noun(c), c.docName, oneKind ? "" : STATUS[c.status] || c.status].filter(Boolean).join(" · "), meta: badge(c), selected: i === selected});
        r.classList.add("mg-row"); r.id = "mg-opt-" + i;
        r.onclick = () => { selected = i; repaint(); };
        return r;
      }));
      if (selected >= 0) conflictList.setAttribute("aria-activedescendant", "mg-opt-" + selected);
    }
    conflictList.onkeydown = e => {
      const n = conflictCount; if (!n) return;
      const to = ({ArrowDown: Math.min(selected + 1, n - 1), ArrowUp: Math.max(selected - 1, 0), Home: 0, End: n - 1})[e.key];
      if (to != null) { e.preventDefault(); selected = to; repaint(); conflictList.querySelector('[aria-selected="true"]')?.scrollIntoView?.({block: "nearest"}); return; }
      const key = ({o: "ours", t: "theirs", b: "both"})[e.key.toLowerCase()];
      if (key && (key !== "both" || result.conflicts[selected].both)) { e.preventDefault(); take(key); }
    };
    function take(choice) {
      const c = result.conflicts[selected]; if (!c) return;
      choices[c.id] = choice;
      const next = result.conflicts.findIndex((x, i) => i > selected && !choices[x.id]);
      if (next >= 0) selected = next;
      repaint();
    }
    function paintDetail() {
      const c = result.conflicts[selected];
      if (!c) {
        detail.replaceChildren(el("h3", "Everything merged", "ui-section-title"), el("p", "Apply the result to the editor, check it, then save. " + WaffleI18n.plural(result.stats.changes, "change came from one side without conflict.", "changes came from both sides without conflict.")));
        return;
      }
      const title = el("h3", [noun(c), c.name].filter(Boolean).join(" "), "ui-section-title");
      const about = el("p", [c.docName, (STATUS[c.status] || c.status).toLowerCase(), c.fields?.length ? "conflicting: " + c.fields.join(", ") : "", c.reason && "merged together: " + c.reason].filter(Boolean).join(" · "), "mg-about");
      const cols = el("div", null, "mg-cols");
      const picture = sketch(c);
      if (picture) {
        const fig = el("figure", null, "mg-figure"), well = el("div", null, "ui-cad-well mg-well");
        well.append(picture);
        const caption = el("figcaption");
        caption.append("Base (dashed), ", K.dot("accent"), " ours and ", K.dot("warning"), " theirs overlaid");
        fig.append(well, caption);
        cols.append(fig);
      }
      const t = el("table", null, "ui-table mg-fields"), hr = el("tr");
      WaffleUI.labelBy(title, t);
      ["Field", labels.base, labels.ours, labels.theirs].forEach((h, i) => { const th = el("th", h, i ? "is-number" : null); th.scope = "col"; hr.append(th); });
      const thead = el("thead"), tb = el("tbody");
      thead.append(hr);
      const raw = {base: c.base, ours: c.sides?.ours ?? c.ours, theirs: c.sides?.theirs ?? c.theirs};
      const keys = new Set([...Object.keys(raw.base || {}), ...Object.keys(raw.ours || {}), ...Object.keys(raw.theirs || {})]);
      const conflicting = new Set((c.fields || []).map(f => f.split(/[.[]/)[0]));
      for (const k of [...keys].sort((a, b) => conflicting.has(b) - conflicting.has(a) || a.localeCompare(b))) {
        if (k === "id") continue;
        const vals = [raw.base?.[k], raw.ours?.[k], raw.theirs?.[k]];
        const differ = JSON.stringify(vals[1]) !== JSON.stringify(vals[0]) || JSON.stringify(vals[2]) !== JSON.stringify(vals[0]);
        if (!differ && !conflicting.has(k)) continue;
        const r = el("tr", null, conflicting.has(k) ? "is-conflict" : null);
        r.append(el("td", fieldLabel(k)));
        vals.forEach((v, n) => r.append(el("td", raw[["base", "ours", "theirs"][n]] === undefined ? (n ? "deleted" : "—") : valueOf(k, v, host.units?.()),
          "is-number" + (n && JSON.stringify(v) !== JSON.stringify(vals[0]) ? " is-changed" : ""))));
        tb.append(r);
      }
      t.append(thead, tb); cols.append(t);
      const sides = [["ours", "Take ours"], ["theirs", "Take theirs"], ...c.both ? [["both", "Keep both"]] : []];
      const choice = K.segmented(sides, {value: choices[c.id], label: "Resolution", onChange: take});
      const hints = {ours: "Keep our version (O)", theirs: "Use their version (T)", both: "Keep ours and add theirs as a copy with a new designator (B)"};
      choice.querySelectorAll(".ui-segment").forEach((b, i) => { b.title = hints[sides[i][0]]; });
      const canvasRow = el("div", null, "mg-canvas");
      canvasRow.append(K.button("Base → ours on canvas", {variant: "quiet", run: () => canvas(c, "ours")}), K.button("Base → theirs on canvas", {variant: "quiet", run: () => canvas(c, "theirs")}));
      detail.replaceChildren(title, about, cols, choice, canvasRow);
    }
    async function canvas(c, which) {
      try { await G.WaffleGit.compare({project: o.base, label: labels.base}, {project: o[which], label: labels[which]}, {doc: c.docId, focus: c.objectId, active:current}); }
      catch (e) { host.info(e.message); }
    }
    function scheduleChecks() {
      clearTimeout(checkTimer);
      drcSession.worker?.cancel();
      const id = ++checkTicket;
      const still = () => id === checkTicket && ready();
      checkTimer = setTimeout(async () => {
        if (!still()) return;
        status("Checking the merged design…");
        drcSession.worker?.again?.();
        let baseError = null;
        if (!baseline) {
          const base = await checks(o.ours, {still, session: drcSession});
          if (!still() || !base) return;
          if (base.drcError) baseError = base.drcError;
          else baseline = base;
        }
        if (!still()) return;
        const now = await checks(resolved(), {still, session: drcSession, skipDrc: !!baseError});
        if (!still() || !now) return;
        const drcError = baseError || now.drcError;
        const part = (name, n, b) => n == null ? "" : name + " " + n + (b != null && b !== n ? " (" + (n > b ? "+" : "") + (n - b) + " vs ours)" : "");
        const drcText = drcError ? "DRC unavailable" : part("DRC", now.drc, baseline?.drc);
        if (drcError) host.info?.("Design Rule Check unavailable: " + drcError);
        const open_ = result.conflicts.filter(x => !choices[x.id]).length;
        status([open_ ? open_ + " unresolved (ours kept)" : "All conflicts resolved", drcText, part("ERC errors", now.erc, baseline?.erc)].filter(Boolean).join(" · "));
      }, 250);
    }
    function repaint() { paintList(); paintDetail(); scheduleChecks(); }
    function ready() {
      if (!d.open) return false;
      if (current()) return true;
      status("The working design changed. Reopen merge review.");
      return false;
    }
    async function applyResult() {
      if (!ready()) return;
      const open_ = result.conflicts.filter(c => !choices[c.id]).length;
      if (open_ && (!await G.WaffleShell.confirm(open_ === 1 ? "It keeps our version." : "They keep our version.",
        {title: "Apply with " + open_ + (open_ === 1 ? " conflict" : " conflicts") + " unresolved?", confirmLabel: "Apply"}) || !ready())) return;
      const project = resolved();
      // A board one side deleted leaves the other side's rules for it in the merged book.
      const gone = [o.base, o.ours, o.theirs].flatMap(p => p?.documents || []).filter(d => d?.kind === "pcb" && !project.documents.some(x => x.id === d.id)).map(d => d.id);
      if (gone.length && project.rules) {
        await G.WaffleLazy.need("WaffleRules");
        if (!ready()) return;
        G.WaffleProjectRules.dropBoards(project, [...new Set(gone)]);
      }
      // A merge that brings in a released revision seals Undo when it applies: said before, in its own confirmation.
      const revisions = G.WaffleRevisions || (project.revisions?.length && await G.WaffleLazy.need("WaffleRevisions"));
      if (!ready()) return;
      const sealing = revisions ? revisions.releasesAdded(host.project().revisions, project.revisions) : [];
      if (sealing.length) {
        const ui = await G.WaffleLazy.need("WaffleRevisionsUI");
        if (!ready() || !await G.WaffleShell.confirm(ui.sealWarning(sealing), {title:"Apply the merge?", confirmLabel:"Apply merge"}) || !ready()) return;
      }
      if (o.active) {
        try {
          const P = await G.WaffleLazy.need("WaffleProposal");
          if (!ready()) return;
          await host.requireProjectClosure({purpose:"comparison",assets:false});
          await o.verifyStages();
          if (!ready()) return;
          const {proposal} = P.build(o.ours, project, {allowV1:false});
          if (proposal) {
            await P.ready(proposal, host.project());
            if (!ready()) return;
            const edit = (fn, label, touched, scope) => G.WaffleFolderProjectUI.atomicEdit(o.folder, () =>
              host.edit(fn, "Resolve Git merge", touched, scope));
            // The merged design is the user's own: keep its designators as Git merged them.
            const applied = P.applyReviewed(host.project(), proposal, {validate:G.Waffle.validate, edit, currentProject:host.project, designators:false});
            if (!applied) return;
          }
          d.close();
          host.info("Merge reviewed in the editor. Save the changed documents before staging the resolution in Git.");
        } catch (error) { host.info(error.message); }
        return;
      }
      d.close();
      if (await host.replaceProject(project, {dirty: true, current})) {
        const drift = G.WaffleSchChannels?.driftNotes?.(project) || [];
        host.info("The merged design is in the editor. Check it, then save." + (drift.length ? " " + drift.join(" ") : ""));
      }
    }
    repaint();
    return {dialog: d, result, choices, take: (id, which) => { const i = result.conflicts.findIndex(c => c.id === id); if (i >= 0) { selected = i; take(which); } }, resolved};
  }

  async function openFromGit(host) {
    const GIT = G.WaffleGit;
    const decode = data => Uint8Array.fromBase64 ? Uint8Array.fromBase64(data) : Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const explain = async (text, versions, verifyStages, resolveRemoved) => {
      const K = await G.WaffleLazy.need("WaffleUIKit");
      let d = null;
      const body = [el("p", text)];
      const labels = {base:"base", ours:"ours", theirs:"theirs"};
      for (const {path, stages, removed} of versions || []) {
        const name = path.split("/").at(-1), edited = removed && stages.find(stage => stage.label === removed.edit)?.data;
        // Each file: what happened to it, its edited records, and its versions to export or keep.
        const tools = stages.map(({label, data}) => K.button("Export " + labels[label], {variant: "quiet", size: "sm", run: async () => {
          try {
            await verifyStages();
            await host.exportFile(label + "-" + name, decode(data));
          } catch (error) { host.info(error.message); }
        }}));
        if (removed && resolveRemoved && edited) {
          const choose = async choice => {
            for (const button of tools) button.disabled = true;
            try {
              await resolveRemoved(path,removed,edited,choice);
              d.close();
              host.info(choice ? "The edited document and its project reference were restored. Stage them in Git when ready." :
                "The project keeps the deletion. Use Git to stage the deletion of the remaining file.");
            } catch (error) { host.info(error.message); }
            finally { for (const button of tools) button.disabled = false; }
          };
          tools.push(K.button("Keep deletion", {variant: "quiet", size: "sm", run: () => choose(false)}), K.button("Restore edited document", {variant: "quiet", size: "sm", run: () => choose(true)}));
        }
        const file = K.section(path, {actions: tools, note: removed ? removed.edit === "ours" ? "Ours edited this document. Theirs deleted it." : "Ours deleted this document. Theirs edited it." : null});
        if (edited) {
          const preview = K.section("Show edited records", {collapsible: true, open: false});
          preview.addEventListener("toggle", () => {
            if (!preview.open || preview.querySelector(".ui-code-block")) return;
            const limit = 24 * 1024;
            preview.append(K.codeBlock(new TextDecoder().decode(decode(edited.slice(0,limit))) + (edited.length > limit ? "\n…" : "")));
          });
          file.append(preview);
        }
        body.push(file);
      }
      const merge = {label: "Merge three files…", role: "primary", run: dialog => { dialog.close(); openFiles(host).catch(e => host.info(e.message)); }};
      d = G.WaffleShell.dialog({title: "Resolve merge conflicts", size: versions ? "medium" : "small", body,
        actions: versions ? [{label: "Close", role: "dismiss"}] : [{label: "Close", role: "dismiss"}, merge]});
      return null;
    };
    if (!GIT?.available()) return explain("Merge conflicts are read from Git: open a project saved in a Git repository in the desktop app while a merge is in progress. Merge three files… merges any base, ours and theirs files.");
    const bound = GIT.bound(), folder = host.folderProject?.(), current = G.WaffleProjectSession.capture(host, {revision:true});
    const active = () => bound() && current();
    const st = await GIT.status();
    if (!active()) throw Error("The active project changed. Reopen merge review.");
    if (!st.conflicted) return explain("This project is not in a merge conflict" + (st.mergeHead ? "." : ": no merge is in progress.") + " With the Waffle merge driver set up (Project › Git › Set up merge driver…), Git merges different objects by itself and leaves only objects changed on both sides for this view.");
    async function verifyStages() {
      const latest = await GIT.status();
      if (!active() || latest.head !== st.head || latest.mergeHead !== st.mergeHead || latest.indexBlob !== st.indexBlob ||
          latest.conflictVersion !== st.conflictVersion) throw Error("The Git conflict changed. Reopen merge review.");
    }
    const review = await GIT.readStages(st.conflicts || [], active);
    await verifyStages();
    if (review.exact) {
      const resolveRemoved = folder?.resolveGitOwner && !folder.readOnly ? (path, owner, edited, chooseEdit) =>
        folder.resolveGitOwner(owner.id,path,
          (manifest,current) => GIT.planRemovedOwner({path,owner,edited,chooseEdit,manifest,current},active), verifyStages) : null;
      return explain("These conflicts need the exact saved records. Choose a resolution where available, or export an original version to inspect it.",
        review.versions, verifyStages, resolveRemoved);
    }
    const [base, ours, theirs] = review.stages.map(stage => stage.project);
    return open(host, {base, ours, theirs, folder, active, verifyStages, nativeConflicts:review.atomic,
      labels: {base: "Base", ours: "Ours" + (st.ref ? " (" + st.ref.replace(/^refs\/heads\//, "") + ")" : ""), theirs: "Theirs" + (st.mergeHead ? " (" + GIT.short(st.mergeHead) + ")" : "")}});
  }
  async function openFiles(host) {
    const current = G.WaffleProjectSession.capture(host, {revision:true});
    const archive = await G.WaffleLazy.need("WaffleProjectArchiveUI");
    const pick = what => {
      if (!current()) return null;
      host.info("Choose the " + what + " project ZIP…");
      return archive.chooseReference();
    };
    const base = await pick("base (common ancestor)"); if (!base) return null;
    const ours = await pick("ours"); if (!ours) return null;
    const theirs = await pick("theirs"); if (!theirs) return null;
    return open(host, {base: base.project, ours: ours.project, theirs: theirs.project, merging: theirs.name + " into " + ours.name,
      labels: {base: "Base · " + base.name, ours: "Ours · " + ours.name, theirs: "Theirs · " + theirs.name}}, current);
  }
  const run = (h, fn) => () => fn(h).catch(e => h.info(e.message));
  function attach(h) {
    h.registerAction?.("merge-conflicts", run(h, openFromGit));
    h.registerAction?.("merge-files", run(h, openFiles));
  }
  if (typeof document !== "undefined") G.WaffleNavCommon?.ready?.(attach);
  return Object.freeze({open, openFromGit, openFiles, attach, checks});
})();
