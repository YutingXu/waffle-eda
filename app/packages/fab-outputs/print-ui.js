"use strict";
// Print user interface: the pages mounted for the system print (the one print path) and the Print and Export PDF
// dialog, whose rail, stage and commands print-report.js shares. The engine is WafflePrint (print.js), which the MCP
// server and the outputs load without this file; app/lazy.js loads this file after it.
//   WafflePrintUI.open(ctx, {mode: "print" | "pdf"})          dialog
//   WafflePrintUI.output({pages, bytes()}, name)               the one print path (also print-report.js)
globalThis.WafflePrintUI = (() => {
  const PDF = globalThis.WafflePDF, MM = 72 / 25.4;
  const {PAPER, LAYER_SETS, DEFAULTS, INFINITE_LAYOUTS, settle, prepareNotebook, readFor, build, prepareDocument, preparePDF, fileName} = globalThis.WafflePrint;

  // ------------------------------------------------------------ browser print
  // Pages are mounted as SVG in a print-only container (print.css hides the
  // editor). macOS (WKWebView has no window.print) and Linux hosts print natively
  // through WaffleHost.printPDF; browsers use window.print().
  function mount(result) {
    unmount();
    const root = document.createElement("div"); root.id = "atrium-print-root";
    const sizes = new Map(), style = document.createElement("style");
    root.append(style);
    for (const p of result.pages) {
      const sheet = document.createElement("div"); sheet.className = "atrium-print-page";
      const size = (p.w / MM).toFixed(3) + "mm " + (p.h / MM).toFixed(3) + "mm";
      if (!sizes.has(size)) sizes.set(size, "waffle" + sizes.size);
      sheet.style.page = sizes.get(size);
      sheet.innerHTML = PDF.svg(p.w, p.h, p.list, {width: p.w / MM, height: p.h / MM, unit: "mm"});
      root.append(sheet);
    }
    style.textContent = [...sizes].map(([size, name]) => "@page " + name + "{size:" + size + ";margin:0}").join("\n");
    document.body.append(root);
    return root;
  }
  function unmount() { document.getElementById("atrium-print-root")?.remove(); }
  async function print(project, options, name, providers={}) {
    const result=await prepareDocument(project,{...options,attachments:false,includeProject:false,projectArchive:undefined},providers,r=>r);
    options?.check?.();
    return output(result, name || fileName(project));
  }
  // The one print path: every print (documents here, reports in print-report.js) ends in it.
  // result = {pages: [{w, h, list}], bytes()}. The app hosts get the PDF bytes (macOS: PDFKit and
  // the system print panel) and the mounted pages (Linux, Windows); only a plain browser uses
  // window.print. A failure is thrown for the caller's dialog status.
  async function output(result, name) {
    if (!result?.pages?.length) throw Error("There is nothing to print.");
    const job = String(name || "Waffle.pdf");
    const root = mount(result);
    try {
      if (globalThis.WaffleHost?.printPDF) return await WaffleHost.printPDF(job, result.bytes());
      if (globalThis.WaffleHost) throw Error("Printing is unavailable in this version of the app.");
      await new Promise(resolve => {
        let done = false; const finish = () => { if (!done) { done = true; resolve(); } };
        addEventListener("afterprint", finish, {once: true});
        globalThis.print(); setTimeout(finish, 600);
      });
      return true;
    } finally { setTimeout(() => root.remove(), 1000); }
  }

  // ------------------------------------------------------------ dialog
  let remembered = null;
  try { remembered = JSON.parse(localStorage.getItem("atrium.print.v1") || "null"); } catch {}
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  // The rail and stage both print dialogs build (this one and print-report.js): settings in sections on the rail, the
  // pages as printed-page thumbnails on the stage; a press on a page enlarges it and a press on that closes it.
  function dialogControls(K, changed) {
    const rail = el("div", null, "ui-workspace-controls"), form = el("div"), stage = el("div", null, "ui-workspace-stage print-stage");
    const grid = el("div", null, "ui-thumbs"), zoom = el("div", null, "print-zoom ui-page-zoom"), body = el("div", null, "ui-split-workspace");
    zoom.hidden = true; zoom.onclick = () => { zoom.hidden = true; };
    rail.append(form); stage.append(grid, zoom); body.append(rail, stage);
    const shown = new Map();   // the images: {scale, url} of each
    const releasePages = () => { for (const {url} of shown.values()) URL.revokeObjectURL(url); shown.clear(); };
    // A page at `scale` CSS pixels per point, no line of it under one screen pixel.
    const show = (img, p, scale) => {
      const old = shown.get(img);
      if (!(scale > 0) || old?.scale === scale) return;
      if (old) URL.revokeObjectURL(old.url);
      const url = URL.createObjectURL(new Blob([PDF.svg(p.w, p.h, p.list, {minStroke: 1 / (scale * devicePixelRatio)})], {type: "image/svg+xml"}));
      shown.set(img, {scale, url}); img.src = url; img.alt = p.title;
    };
    // The pages at the size they have now: drawn again once the stage has another size.
    let draw = () => {}, resized = 0;
    new ResizeObserver(() => { clearTimeout(resized); resized = setTimeout(() => draw(), 100); }).observe(stage);
    function paintPages(pages, caption) {
      releasePages();
      let large = null;
      const enlarge = () => {
        if (!large || zoom.hidden) return;
        const [img, p] = large, room = side => zoom[side] - 2 * parseFloat(getComputedStyle(zoom).paddingInlineStart);
        show(img, p, Math.min(1, room("clientWidth") / p.w, room("clientHeight") / p.h));
      };
      grid.replaceChildren(...pages.map((p, n) => {
        const img = el("img", null, "ui-page-art");
        const thumb = K.thumb({label: caption(p, n + 1), art: img, face: "print", run: () => {
          large = [el("img", null, "ui-page-art"), p];
          zoom.hidden = false; enlarge(); zoom.replaceChildren(large[0]);
        }});
        thumb.title = p.title; thumb.style.setProperty("--ui-thumb-ratio", p.w + " / " + p.h);
        return thumb;
      }));
      const thumbs = [...grid.querySelectorAll("img")];
      draw = () => { thumbs.forEach((img, n) => show(img, pages[n], img.clientWidth / pages[n].w)); enlarge(); };
      draw();
    }
    const choice = (label, values, value, onSelect) => K.propRow(label, K.select(values, {value, onChange: v => { onSelect(v); changed(); }}));
    const check = (label, on, fn) => K.checkbox(label, {checked: on, onChange: v => { fn(v); changed(); }});
    // Each section is a group named by its heading, as the fieldsets it replaces were.
    const section = (title, {note} = {}, ...rows) => {
      const s = K.section(title, {note}, ...rows);
      s.setAttribute("role", "group"); s.setAttribute("aria-label", title);
      form.append(s); return s;
    };
    return {body, form, choice, check, section, paintPages, clearPages: () => grid.replaceChildren(), releasePages};
  }
  // The other output beside the one that opened the dialog, Cancel, and the opening command as the primary. Enter in a
  // field presses nothing; Mod+P in the dialog runs Print… or Export PDF… (editor.js printTarget). work(button, signal)
  // returns the status it ends with; a cancelled one has none, and the preview's status is back. The dialog stays open.
  // rest(d, text) is the preview's status. It waits behind that of an output, which stands until the next output or, once
  // it has ended, a changed choice: changed().
  function outputActions(mode, work) {
    let resting = null, said = null, busy = false;
    const act = (label, which) => ({label, async run(d, signal) {
      const K = globalThis.WaffleUIKit;
      busy = true;
      d.update({status: said = K.statusLine("Working…", {busy: true})});
      try { const text = await work(which, signal); said = text && K.statusLine(text); }
      catch (e) { said = !signal.aborted && e?.name !== "AbortError" && K.statusLine(e.message || String(e), {tone: "danger"}); } // silent: cancelled
      busy = false;
      if (said || d.open) d.update({status: said || resting});
      return false;
    }});
    const print = act("Print…", "print"), pdf = act("Export PDF…", "pdf"), primary = mode === "pdf" ? pdf : print;
    Object.assign(primary, {role: "primary", default: false});
    return {actions: [mode === "pdf" ? print : pdf, {label: "Cancel", role: "dismiss"}, primary],
      rest(d, text) { resting = text; if (!said) d.update({status: text}); },
      changed() { if (!busy) said = null; }};
  }
  // A dialog of these actions runs one of them for Mod+P.
  function printTarget(d, actions) {
    d.dataset.printTarget = "";
    d.addEventListener("atrium-print", e => { e.stopPropagation(); actions.find(a => a.label === (e.detail?.mode === "pdf" ? "Export PDF…" : "Print…")).button.click(); });
  }
  async function open(ctx, how = {}) {
    let {project} = ctx; const host = globalThis.WaffleNavHost, folder = host?.project?.() === project ? host.folderProject?.() : null;
    // A folder project lists every document of its manifest; the preview and the output read the chosen ones.
    const docs = (folder ? folder.documents() : project.documents).filter(d => d.kind === "schematic" || d.kind === "pcb" || d.kind === "drawing" && globalThis.WaffleDrawing);
    const loaded = id => project.documents.find(doc => doc.id === id);
    if (!docs.length) { ctx.info?.("This project has no sheets or boards to print."); return; }
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return;
    const variants = globalThis.WaffleVariants?.list?.(project) || [];
    const initialVariant = how.variant !== undefined
      ? (how.variant ? globalThis.WaffleVariants?.find?.(project, how.variant)?.id ?? "" : "")
      : (globalThis.WaffleVariants?.current(project)?.id ?? "");
    const {variant: _savedVariant, ...saved} = remembered || {};
    void _savedVariant;
    const o = {...DEFAULTS, attachments:true, ...saved, properties: remembered?.properties ?? (remembered?.links ?? DEFAULTS.links), includeProject:false, documents: docs.map(d => d.id), parameters: {...(saved.parameters || {})}};
    if (variants.length) o.variant = initialVariant;
    const {body, choice, check, section, paintPages, clearPages, releasePages} = dialogControls(K, changed);
    // Documents. A folder project starts with the current document, as Print does in Altium Designer: the whole
    // project is one click away, and reading it is not the price of opening the dialog.
    const current = ctx.doc?.id, chosen = new Set(how.documents || (folder && current ? [current] : o.documents));
    const docBoxes = docs.map(doc => check(doc.name + (doc.kind === "pcb" ? " (board)" : doc.kind === "drawing" ? " (drawing)" : ""), chosen.has(doc.id), v => { v ? chosen.add(doc.id) : chosen.delete(doc.id); }));
    // The two presets of the ticks: the one they match is pressed, neither when they match neither.
    const presets = {all: docs.map(x => x.id), current: current ? [current] : []};
    const quick = K.segmented([["all", "Whole project"], ["current", "Current document"]], {label: "Document preset", onChange: v => {
      chosen.clear(); presets[v].forEach(i => chosen.add(i)); docBoxes.forEach((l, n) => { l.querySelector("input").checked = chosen.has(docs[n].id); }); changed();
    }});
    const showPreset = () => {
      const match = Object.keys(presets).find(k => presets[k].length === chosen.size && presets[k].every(i => chosen.has(i)));
      quick.select(match);
    };
    section("Documents", {}, quick, ...docBoxes);
    const sets = new Set(o.layerSets);
    section("Board layer sets (one page each)", {}, ...LAYER_SETS.map(s => check(s.name, sets.has(s.id), v => { v ? sets.add(s.id) : sets.delete(s.id); })));
    section("Page", {},
      choice("Paper", Object.keys(PAPER).map(k => [k, k + " · " + PAPER[k].map(v => +v.toFixed(1)).join(" × ") + " mm"]), o.paper, v => { o.paper = v; }),
      choice("Orientation", [["auto", "Automatic (per page)"], ["landscape", "Landscape"], ["portrait", "Portrait"]], o.orientation, v => { o.orientation = v; }),
      choice("Scale", [["fit", "Fit to page"], ["1", "1:1 (exact)"], ["2", "2:1"], ["4", "4:1"], ["0.5", "1:2"]], o.scale, v => { o.scale = v === "fit" ? "fit" : +v; }),
      choice("Margins", [[5, "5 mm"], [10, "10 mm"], [15, "15 mm"], [20, "20 mm"]], o.margin, v => { o.margin = +v; }),
      check("Tile at 1:1 when larger than the paper (drawings, fixed scales)", o.tile !== false, v => { o.tile = v; }));
    const scale = K.field({type: "number", value: String(o.infiniteScale || 1), onInput: (_v, input) => { if (input.valueAsNumber > 0) { o.infiniteScale = input.valueAsNumber; changed(); } }});
    scale.step = "any"; scale.min = "0.000001";
    const ratio = K.propRow("Tile scale (1 = 1:1)", scale);
    const layout = choice("Layout", INFINITE_LAYOUTS, settle(o).infiniteLayout, v => { o.infiniteLayout = v; ratio.hidden = v !== "tile"; });
    ratio.hidden = settle(o).infiniteLayout !== "tile";
    const infinite = section("Infinite sheets", {}, layout, ratio);
    // Shown for a chosen sheet that is infinite, once it is read.
    const showInfinite = () => { infinite.hidden = !docs.some(doc => chosen.has(doc.id) && loaded(doc.id)?.sheet?.infinite === true); };
    showInfinite();
    const outputRows = [];
    if (variants.length) {
      outputRows.push(choice("Variant", [["", "Base design"], ...variants.map(v => [v.id, v.name])], o.variant, v => { o.variant = v; }));
    }
    outputRows.push(
      choice("Colour", [["color", "Colour"], ["grey", "Greyscale"], ["mono", "Monochrome"]], o.color, v => { o.color = v; }),
      check("White schematic sheet", o.whiteBackground, v => { o.whiteBackground = v; }),
      check("Links and bookmarks (Smart PDF)", o.links, v => { o.links = o.bookmarks = v; }),
      check("Board footer and scale bar", o.footer, v => { o.footer = v; }),
      check("Cross out not-fitted parts", o.notFitted !== false, v => { o.notFitted = v; }),
      check("Include comments", !!o.comments, v => { o.comments = v; needComments(); }));
    section("Output", {}, ...outputRows);
    const providers={...ctx.pdfProviders};
    if (!providers.acquireSavedExportSnapshot && host?.folderProject?.() &&
        (globalThis.WaffleProjectArchiveUI || globalThis.WaffleLazy?.modules?.().includes("WaffleProjectArchiveUI"))) {
      providers.acquireSavedExportSnapshot=async args=>{
        const archive=globalThis.WaffleProjectArchiveUI || await globalThis.WaffleLazy.need("WaffleProjectArchiveUI");
        if (args.signal?.aborted || ctx.isCurrent?.() === false) return null;
        return (archive.chooseSavedExportSnapshot || archive.acquireSavedExportSnapshot)({...args,host});
      };
    }
    const archive=check("Attach portable project ZIP",false,v=>{o.includeProject=v;});
    archive.querySelector("input").disabled=!providers.acquireSavedExportSnapshot;
    archive.title=!providers.acquireSavedExportSnapshot ? "Requires a saved portable project snapshot." : "Pages, BOM, netlist and ZIP use the same saved project.";
    section("Smart PDF",{},check("Viewer layers",o.viewerLayers !== false,v=>{o.viewerLayers=v;}),
      choice("Schematic notes",[["sheet","Sheet print setting"],["yes","Include"],["no","Exclude"]],
        o.includeNotes==null ? "sheet" : o.includeNotes ? "yes" : "no",v=>{o.includeNotes=v==="sheet" ? undefined : v==="yes";}),
      check("Part property notes",o.properties,v=>{o.properties=v;}),
      check("Searchable text",o.searchable !== false,v=>{o.searchable=v;}),
      check("Attach whole-project BOM and netlist",o.attachments,v=>{o.attachments=v;}),archive);
    // review-comments: comment pins stay out of outputs unless chosen here; the module loads on demand.
    const needComments = () => { if (o.comments && !globalThis.WaffleReviewComments) globalThis.WaffleLazy?.need?.("WaffleReviewComments").then(() => changed(), () => {}); };
    needComments();
    section("Title block values", {note: "Sheet parameters win; these fill blanks for this print (=DocumentNumber, =Revision…)."},
      ...[["DocumentNumber", "Document number"], ["Revision", "Revision"], ["DrawnBy", "Drawn by"], ["CompanyName", "Company"]].map(([key, label]) =>
        K.propRow(label, K.field({value: o.parameters[key] || "", placeholder: "From the sheet or project", onInput: v => { o.parameters[key] = v; changed(); }}))));
    let timer = 0, revision = 0, preview, d = null;
    const options = () => ({...o, netColours:WaffleNetsPanel.override(), documents: docs.filter(x => chosen.has(x.id)).map(x => x.id), layerSets: LAYER_SETS.filter(s => sets.has(s.id)).map(s => s.id)});
    function changed() {
      showPreset();
      revision++; output.changed(); preview?.abort(); clearTimeout(timer); timer = setTimeout(refresh, 160);
      try { const {documents, variant, ...keep} = options(); void documents; void variant; localStorage.setItem("atrium.print.v1", JSON.stringify(keep)); remembered = keep; } catch {}
    }
    async function refresh() {
      if (!d.open || ctx.isCurrent?.() === false) return;
      project=ctx.project; const ticket=revision, selected=options();
      preview=new AbortController();
      const opened=preview, current=()=>!opened.signal.aborted && ticket===revision && d.open && ctx.isCurrent?.() !== false;
      let result, pages;
      const record=output=>{
        result=output;
        return output.pages;
      };
      try {
        if (folder) {
          output.rest(d, "Reading the chosen documents…");
          await readFor(folder,{...selected,attachments:false,signal:opened.signal});
          if (!current()) return;
          showInfinite();
        }
        const media=docs.some(doc=>chosen.has(doc.id) && loaded(doc.id)?.items.some(item=>item.kind==="image" && item.asset || item.widget?.fallback?.assetRef));
        if (media) {
          pages=await prepareDocument(project,{...selected,includeProject:false,attachments:false,signal:opened.signal},providers,record);
        } else {
          await prepareNotebook(project,selected.documents,providers.resolveAsset);
          if (!current()) return;
          pages=record(build(project,selected));
        }
      } catch (e) {
        if (current()) { clearPages(); output.rest(d, e.message || String(e)); }
        return;
      }
      if (!current()) return;
      paintPages(pages, (p, n) => n + ". " + p.title);
      output.rest(d, result.pages.length + " page" + (result.pages.length === 1 ? "" : "s") + " · " + WaffleI18n.plural(result.links, "cross-reference link") +
        (result.notes.length ? " · " + result.notes.join(" ") : ""));
    }
    const output = outputActions(how.mode, async (which, signal) => {
      project = ctx.project; const ticket = revision;
      const unchanged = host?.project?.() === project && WaffleProjectSession.capture(host, {revision:true});
      const check = WaffleProjectSession.exportCheck(() => ctx.isCurrent?.() !== false && (!unchanged || unchanged()), {signal, settings: () => ticket === revision});
      check();
      if (which === "print") return await print(project,{...options(),signal,check},undefined,providers) === false ? "" : "Sent to the printer.";
      const bytes = await preparePDF(project, {...options(),signal},providers), name = fileName(project);
      check();
      if (!await ctx.exportFile(name, bytes)) return "";
      if (ctx.isCurrent?.() !== false) ctx.info?.("Exported " + name);
      return "Exported " + name + " · " + Math.round(bytes.length / 1024) + " KB";
    });
    d = globalThis.WaffleShell.dialog({title: (how.mode === "pdf" ? "Export PDF" : "Print") + " · " + (project.name || "Project"), size: "large", height: 760, labelWidth: 120,
      className: "print-dialog", body: [body], actions: output.actions, initialFocus: () => quick.querySelector("button"),
      onClose() { clearTimeout(timer); preview?.abort(); releasePages(); }});
    printTarget(d, output.actions);
    showPreset();
    refresh();
    return d;
  }

  return Object.freeze({open, dialogControls, outputActions, printTarget, print, output, mount, unmount});
})();
