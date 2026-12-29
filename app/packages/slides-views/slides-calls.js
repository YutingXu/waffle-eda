"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleSchSemantics && typeof require === "function") require("../../kernel/model/sch-semantics.js");
// WaffleAPI slides.list & slides.render handlers registered into Level-7 WaffleAPICalls.
(() => {
  const SLIDE_RENDER_OPTIONS = {
    width: v => Number.isFinite(v) && v >= 64 && v <= 3840 || "a number of pixels from 64 to 3840",
    height: v => Number.isFinite(v) && v >= 64 && v <= 3840 || "a number of pixels from 64 to 3840",
    color: v => ["color", "grey", "mono"].includes(v) || "\"color\", \"grey\" or \"mono\"",
    includeTitle: v => typeof v === "boolean" || "true or false",
    includeTables: v => typeof v === "boolean" || "true or false",
    recordLinks: v => typeof v === "boolean" || "true or false"
  };
  function slideRenderOptions(o) {
    const out = {};
    for (const [key, value] of Object.entries(o)) {
      if (value === undefined) continue;
      const check = Object.prototype.hasOwnProperty.call(SLIDE_RENDER_OPTIONS, key) ? SLIDE_RENDER_OPTIONS[key] : null;
      if (!check) throw Error("slides.render: unknown option " + key + " (use " + Object.keys(SLIDE_RENDER_OPTIONS).join(", ") + ").");
      const ok = check(value);
      if (ok !== true) throw Error("slides.render: " + key + " must be " + ok + ".");
      out[key] = value;
    }
    return out;
  }
  const slideLink = (V, p, id) => V.pageSourceLink?.(p, id) ?? null;

  async function slidesList(ctx, o = {}) {
    if (o != null && !ctx.plain(o)) throw Error("slides.list expects an options object.");
    o = o || {};
    if (o.ids != null && (!Array.isArray(o.ids) || o.ids.some(id => typeof id !== "string")))
      throw Error("slides.list: ids must be an array of slide ids.");
    const p = ctx.project();
    if (!(p.slides?.length) && !globalThis.WaffleSlides && !ctx.canNeedModules()) {
      return {projectId: p.id ?? null, projectName: p.name ?? "Waffle", slides: []};
    }
    const current = ctx.capture();
    await ctx.needModules(["WaffleSavedViews", "WaffleSlides", "WaffleLinkRecord"]);
    await ctx.atRest(() => ctx.checkRead(current));
    const S = globalThis.WaffleSlides, V = globalThis.WaffleSavedViews;
    if (!S || !V) throw Error("Slides support is unavailable in this build.");
    const refs = ctx.documentRefs();
    const docMap = new Map([...refs, ...(p.documents || [])].map(d => [d.id, d]));
    const byId = new Map(S.list(p).map(s => [s.id, s]));
    const chosen = o.ids ? o.ids.map(id => byId.get(id)).filter(Boolean) : S.list(p);
    const described = S.describeMany(p, {offset: 0, limit: Math.max(chosen.length, S.list(p).length, 1)}, refs);
    const descMap = new Map(described.slides.map(d => [d.id, d]));
    return {
      projectId: p.id ?? null,
      projectName: p.name ?? "Waffle",
      slides: chosen.map(slide => {
        const d = descMap.get(slide.id) || {};
        const doc = d.documentId ? docMap.get(d.documentId) : null;
        let status = d.status || "ready";
        if (status === "ready" && slide.source?.kind === "frame" && Array.isArray(doc?.items)) {
          const frame = doc.items.find(i => i.id === slide.source.frameId);
          if (!frame || !WaffleSchSemantics.isFrame(frame))
            status = "missing-frame";
        }
        const uri = slideLink(V, p, slide.id);
        return {
          id: slide.id,
          name: slide.name,
          aspect: slide.aspect || "16:9",
          notes: typeof slide.notes === "string" ? slide.notes : "",
          source: ctx.clone(slide.source),
          documentId: d.documentId ?? null,
          documentName: doc?.name ?? null,
          documentKind: doc?.kind ?? null,
          status,
          uri
        };
      })
    };
  }

  async function slidesRender(ctx, id, o = {}) {
    if (typeof id !== "string" || !id) throw Error("slides.render expects a slide id.");
    if (o != null && !ctx.plain(o)) throw Error("slides.render expects an options object.");
    o = slideRenderOptions(o || {});
    const current = ctx.capture();
    await ctx.needModules(["WaffleSavedViews", "WaffleSlides", "WafflePrint", "WaffleLinkRecord"]);
    await ctx.atRest(() => ctx.checkRead(current));
    const S = globalThis.WaffleSlides, V = globalThis.WaffleSavedViews, P = globalThis.WafflePrint;
    if (!S || !V || !P?.renderPresentationSlide) throw Error("Slide rendering is unavailable in this build.");
    const p = ctx.project(), slide = S.find(p, id);
    if (!slide) throw Error("Slide " + id + " was not found.");
    const refs = ctx.documentRefs();
    const documentId = slide.source?.kind === "frame" ? slide.source.documentId : V.find(p, slide.source?.savedViewId)?.documentId;
    let doc = documentId ? V.document(p, documentId, refs) : null;
    const folder = ctx.folderOf(p);
    if (documentId && doc && !doc.missing && !Array.isArray(doc.items) && folder) {
      doc = await folder.ensureDocument(documentId, {purpose: "Slides export"});
    }
    if (doc?.kind === "drawing") await ctx.needModules(["WaffleDrawing"]);
    if (doc?.kind === "panel") await ctx.needModules(["WafflePanel"]);
    if (o.includeTables) await ctx.needModules(["WaffleSheetWidgets", "WaffleTableVisual"]);
    await ctx.atRest(() => ctx.checkRead(current));
    const view = await S.resolve(p, id, {
      doc, refs, revision: ctx.revision(),
      query: V.queryResolver({source: "editor", project: p, revision: ctx.revision(), services: {enabled: f => !!globalThis.WaffleButter?.state?.(f)?.enabled}})
    });
    await ctx.atRest(() => ctx.checkRead(current));
    if (!view.camera) throw Error("The source of slide \u201c" + slide.name + "\u201d is unavailable (" + view.status + ").");
    const notes = [];
    if (view.missingSelection?.length) notes.push(slide.name + ": some highlighted objects are missing.");
    if (view.filter && view.filter.status !== "complete") notes.push(slide.name + ": the saved filter could not finish.");
    const job = {...view, title: slide.name, camera: V.restore(view.camera), aspect: slide.aspect || "16:9", margin: 0, uri: slideLink(V, p, id)};
    if (folder && P.readFor) { await P.readFor(folder, {presentation: [job]}); await ctx.atRest(() => ctx.checkRead(current)); }
    const rendered = await P.renderPresentationSlide(p, job, {...o, includeTitle: o.includeTitle === true});
    const png = ctx.cleanBinaryPayload(rendered.png, "slides.render png");
    return {
      width: rendered.width,
      height: rendered.height,
      png,
      warnings: [...notes, ...(rendered.warnings || [])],
      recordLinks: rendered.recordLinks || [],
      tables: rendered.tables || []
    };
  }

  WaffleKernelHost.when("apiCalls", C => {
    C.registerMethod("slides.list", {permission: "read:project", onDemand: true, run: slidesList});
    C.registerMethod("slides.render", {permission: "read:project", onDemand: true, run: slidesRender});
  }, "slides-calls");
})();
