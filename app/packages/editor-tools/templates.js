"use strict";
// Project templates for the start page and File → New.
//
//   WaffleTemplates.list()                 -> [{id, title, summary, detail, outline, thumbnail, needs}]
//   WaffleTemplates.build(id, {name, prefs, starter}) -> Promise<project>
//   WaffleTemplates.make(id, {name, prefs, starter})  -> unvalidated project, synchronously (needs already loaded)
//   WaffleTemplates.register(spec)          -> adds a template (extensions and contributions)
//   WaffleTemplates.preview(id)             -> Promise<declared thumbnail geometry, or null>
//   WaffleTemplates.base(ctx)               -> {project, sch, pcb}: the starting project a build() extends
//
// A template is plain data plus a build(ctx) function that returns an ordinary Waffle project,
// so a contribution is one register() call. build() runs after the modules it lists in `needs`
// have loaded through WaffleLazy (stack-up, fab profiles, rigid-flex). Every board takes its rules
// from a built-in fab profile or preset (JLCPCB's are the sourced fab presets, app/packages/fab-outputs/presets/jlcpcb.json, the
// same rules as the Fab Preset start boards), so DRC is right from the first track. ctx.prefs supplies the user's defaults (units, grids, sheet size).
globalThis.WaffleTemplates = (() => {
  const A = () => globalThis.Waffle;
  const rect = (w, h) => [[0, 0], [w, 0], [w, h], [0, h]];
  const chamfered = (w, h, c) => [[c, 0], [w - c, 0], [w, c], [w, h - c], [w - c, h], [c, h], [0, h - c], [0, c]];
  const BOARD = ["WaffleStackup", "WaffleViaStack", "WaffleRules", "WaffleFabProfiles"];
  const TEMPLATES = [];
  const plainOutline = o => Array.isArray(o) && o.length >= 3 && o.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));

  function register(spec) {
    if (!spec || typeof spec.id !== "string" || !spec.id || typeof spec.build !== "function") throw Error("A template needs an id and a build function.");
    const outline = plainOutline(spec.outline) ? spec.outline.map(p => [...p]) : null;
    // Cards use their declared outline. Templates can also describe layers, impedance
    // profiles, regions, bend lines and part bounds without loading a board editor.
    const thumbnail = outline && {layers: null, profiles: 0, regions: [], bends: [], parts: [],
      ...spec.thumbnail, outline: outline.map(p => [...p])};
    const t = {id: spec.id, title: String(spec.title || spec.id), summary: String(spec.summary || ""), detail: String(spec.detail || ""),
      outline, thumbnail, ...(spec.paper ? {paper:spec.paper} : {}), needs: Array.isArray(spec.needs) ? [...spec.needs] : [], build: spec.build, order: spec.order ?? 100 + TEMPLATES.length};
    const i = TEMPLATES.findIndex(x => x.id === t.id);
    if (i >= 0) TEMPLATES[i] = t; else TEMPLATES.push(t);
    TEMPLATES.sort((a, b) => a.order - b.order);
    return {dispose() { const k = TEMPLATES.indexOf(t); if (k >= 0) TEMPLATES.splice(k, 1); }};
  }
  const list = () => TEMPLATES.map(({build, ...t}) => ({...t, outline: t.outline && t.outline.map(p => [...p])}));

  // ------------------------------------------------------------------ shared steps
  function base(ctx) {
    const lib = [...(globalThis.WaffleParts?.catalogue || [])];
    const p = A().project(ctx.name || "Untitled", lib);
    const pref = k => ctx.prefs?.[k];
    if (pref("general.units") === "mil") p.units = "mil";
    const [sch, pcb] = p.documents;
    // The new-sheet preferences, mapped by their owner, as for a sheet added to a project.
    if (ctx.prefs && Object.keys(ctx.prefs).length) for (const d of [sch, pcb]) WafflePrefs.sheetDefaults(d, ctx.prefs);
    if (ctx.starter) for (const d of ctx.starter) if (!p.library.some(x => x.id === d.id)) p.library.push(d);
    return {project: p, sch, pcb};
  }
  function stack(board, layers) {
    const S = globalThis.WaffleStackup;
    if (!S) return null;
    const st = S.preset(layers); delete st.derived;
    board.stackup = JSON.parse(JSON.stringify(st));
    return board.stackup;
  }
  // Impedance profiles on the outer layers, each referenced to the adjacent inner plane:
  // [id, name, type, target ohms, pair gap?]. Widths are left blank, so they are solved
  // from the stack-up (and re-solved when it changes).
  function profiles(st, list) {
    const cu = st.layers.filter(globalThis.WaffleStackup.isCopper).map(l => l.key), inner = cu.length > 2;
    const ref = side => side ? [inner ? cu.at(-2) : cu[0], null] : [null, inner ? cu[1] : cu.at(-1)];
    return list.map(([id, name, type, target, gap]) => ({id, name, type, target, tolerance: 10,
      layers: {[cu[0]]: {enabled: true, ...(gap ? {gap} : {}), reference: ref(0)}, [cu.at(-1)]: {enabled: true, ...(gap ? {gap} : {}), reference: ref(1)}}}));
  }
  function fab(project, board, id) {
    const F = globalThis.WaffleFabProfiles;
    if (!F) { board.notes.push("Fab profile " + id + " was not applied: the fab profiles module did not load."); return; }
    F.install(board, F.applyProfile(board, id, {mode: "replace", project}), project);
    board.notes.push("Rules from the " + F.get(id).name + " fab profile. " + F.APPROX);
  }
  // A placed part on both documents, linked like an ECO-synchronised pair.
  function pair(p, sch, pcb, defId, ref, sAt, bAt) {
    let def = p.library.find(d => d.id === defId);
    if (!def) { def = globalThis.WaffleStarterLibrary?.defs().find(d => d.id === defId); if (!def) return; p.library.push(def); }
    const common = {kind: "part", ref, def: defId, value: def.value || "", link: "link-" + ref, pinNets: {}};
    if (def.symbol && sAt) sch.items.push({...common, id: A().id(), x: sAt[0], y: sAt[1], angle: sAt[2] || 0});
    if (def.footprint && bAt) pcb.items.push({...common, id: A().id(), x: bAt[0], y: bAt[1], angle: bAt[2] || 0});
  }

  // ------------------------------------------------------------------ built-in templates
  register({id: "blank", order: 0, title: "Blank project", summary: "One schematic sheet and an empty board.",
    detail: "No outline or rules yet: draw the board shape when you are ready.", build: ctx => base(ctx).project});
  for (const [n, paper] of ["A4","A3","Letter","infinite"].entries()) {
    const infinite = paper === "infinite";
    register({id:"sheet-"+paper.toLowerCase(), order:(n+1)/10, paper,
      title:infinite ? "Infinite canvas" : paper+" sheet",
      summary:infinite ? "A schematic that grows with the drawing." : "A blank schematic on "+paper+" paper.",
      build:ctx=>{
        const {project,sch}=base(ctx);
        sch.sheet={...sch.sheet,...(infinite?{infinite:true}:{size:paper})};
        return project;
      }});
  }
  register({id: "2l-100x80-jlc", order: 1, title: "2-layer board, 100 × 80 mm", summary: "Standard 1.6 mm two-layer board with JLCPCB-style rules.",
    detail: "Track, space, via and annular-ring rules from the JLCPCB 2-layer profile.", outline: rect(100, 80), thumbnail: {layers: 2}, needs: BOARD,
    build: ctx => { const {project, pcb} = base(ctx); pcb.name = "Board 100×80"; pcb.outline = rect(100, 80); stack(pcb, 2); fab(project, pcb, "jlcpcb-2l"); return project; }});
  register({id: "4l-impedance", order: 2, title: "4-layer board, controlled impedance", summary: "Signal / GND / PWR / Signal with 50 Ω and 90 Ω differential profiles.",
    detail: "Profiles on both outer layers, referenced to the adjacent planes. Widths are solved from the stack-up.", outline: rect(80, 60), thumbnail: {layers: 4, profiles: 3}, needs: [...BOARD, "WaffleImpedance"],
    build: ctx => {
      const {project, pcb} = base(ctx); pcb.name = "Board 80×60 (4 layers)"; pcb.outline = rect(80, 60);
      const st = stack(pcb, 4);
      if (st) st.impedanceProfiles = profiles(st, [["se50", "50 Ω single-ended", "single", 50], ["diff90", "90 Ω differential (USB)", "diff", 90, .15], ["diff100", "100 Ω differential", "diff", 100, .2]]);
      fab(project, pcb, "jlcpcb-4l");
      return project;
    }});
  // A generic plug-on board for popular microcontroller boards: 68.6 × 53.3 mm with four header
  // rows along the long edges. Positions are approximate; check them against your base board.
  register({id: "shield", order: 3, title: "Microcontroller shield, 68.6 × 53.3 mm", summary: "Two-layer plug-on board with four header rows along the long edges.",
    detail: "Header positions are approximate. Check them against your base board before ordering. Header pins carry No ERC markers until you wire them.", outline: chamfered(68.58, 53.34, 2.54), needs: [...BOARD, "WaffleStarterLibrary", "WaffleSchPlace", "WaffleERC"],
    thumbnail: {layers: 2, parts: [[17.49, .72, 38.39, 4.09], [40.35, .72, 61.25, 4.09], [20.03, 48.98, 40.93, 52.35], [45.44, 48.98, 61.24, 52.35]]},
    build: ctx => {
      const {project, sch, pcb} = base(ctx); pcb.name = "Shield"; pcb.outline = chamfered(68.58, 53.34, 2.54); stack(pcb, 2); fab(project, pcb, "jlcpcb-2l");
      const rows = [["J1", "starter-hdr-1x8", [27.94, 2.54]], ["J2", "starter-hdr-1x8", [50.8, 2.54]], ["J3", "starter-hdr-1x8", [30.48, 50.8]], ["J4", "starter-hdr-1x6", [53.34, 50.8]]];
      rows.forEach(([ref, id, at], i) => pair(project, sch, pcb, id, ref, [50.8 + i * 25.4, 76.2, 0], [at[0], at[1], 90]));
      // The headers are deliberately unwired, so a fresh shield compiles clean (Place › Directives
      // › No ERC on unused pins does the same for any part).
      globalThis.WaffleSchPlace?.noErcUnused(sch, new Map(project.library.map(d => [d.id, d])));
      return project;
    }});
  register({id: "rigid-flex", order: 4, title: "Rigid-flex example", summary: "Two rigid ends joined by a two-layer flex tail with a 90° bend.",
    detail: "Four-layer rigid stack, a polyimide flex on the two inner layers that runs through the rigid ends, board regions and one bend line.", outline: rect(100, 30), needs: [...BOARD, "WaffleRigidFlex"],
    thumbnail: {layers: 4, profiles: 2, bends: [[[50, 0], [50, 30]]], regions: [
      {points: [[65, 0], [100, 0], [100, 30], [65, 30]], flex: false},
      {points: [[65, 30], [35, 30], [35, 0], [65, 0]], flex: true},
      {points: [[35, 30], [0, 30], [0, 0], [35, 0]], flex: false}]},
    build: ctx => {
      const {project, pcb} = base(ctx), S = globalThis.WaffleStackup, RF = globalThis.WaffleRigidFlex;
      pcb.name = "Rigid-flex"; pcb.outline = rect(100, 30);
      const st = stack(pcb, 4);
      if (st && S?.flexLayers && RF) {
        const cu = st.layers.filter(S.isCopper), inner = cu.slice(1, 3);
        // The flex is the middle of the board: its two copper layers are neighbours in the rigid ends too, on the
        // same polyimide core. They carry signals, not planes, across the bend.
        inner.forEach((l, i) => { l.type = "Signal"; l.name = "Inner Layer " + (i + 1); delete l.net; });
        // A 100 µm polyimide core (not the 50 µm default) keeps the solved 50 Ω and 90 Ω widths on
        // the flex above the fab's minimum track width.
        const flex = S.flexLayers(inner.map(l => l.key), cu), core = flex.find(l => l.type === "Dielectric");
        core.thickness = .1;
        Object.assign(st.layers.find((l, i) => l.type === "Dielectric" && st.layers[i - 1] === inner[0]), core, {name: "Flex core"});
        st.substacks = [{id: "flex", name: "Flex", flex: true, layers: flex}];
        S.splitRegion(pcb, {a: [35, -1], b: [35, 31]}); S.splitRegion(pcb, {a: [65, -1], b: [65, 31]});
        const mid = RF.regions(pcb).find(g => RF.geometry.inside([50, 15], g.points));
        if (mid) S.assignStack(pcb, mid.id, "flex");
        const cx = g => g.points.reduce((t, q) => t + q[0], 0) / g.points.length;
        (pcb.stackup.regions || []).slice().sort((a, b) => cx(a) - cx(b)).forEach((g, i, all) => { g.name = all.length === 3 ? ["Left rigid", "Flex tail", "Right rigid"][i] : "Region " + (i + 1); });
        // IPC-2223 static bend: radius at least 10x the finished flex (2 layers, 0.195 mm here,
        // so 1.95 mm). 3 mm leaves margin for a thicker coverlay or a stiffener later.
        RF.addBend(pcb, {a: [50, 0], b: [50, 30], angle: 90, radius: 3, name: "Bend 1"});
        // The profiles have widths on the outer layers over the inner ones, and on the inner layers over each other.
        st.impedanceProfiles = profiles(st, [["se50", "50 Ω single-ended", "single", 50], ["diff90", "90 Ω differential (USB)", "diff", 90, .2]]);
        for (const p of st.impedanceProfiles) inner.forEach((l, i) => {
          p.layers[l.key] = {...p.layers.Top, reference: i ? [inner[0].key, null] : [null, inner[1].key]};
        });
        globalThis.WaffleStackup?.touch?.(pcb); // in place, after the bend edits read the stack
      }
      fab(project, pcb, "jlcpcb-4l");
      return project;
    }});

  // The preset brings the flex stack and rules, and keeps the bend line.
  register({id: "fpc-2l", order: 4.5, title: "2-layer flexible circuit, 80 × 20 mm", summary: "An all-flex strip with one 90° bend line and JLCPCB's FPC limits.",
    detail: "Polyimide stack, coverlay, bend and via rules from the JLCPCB 2-layer FPC preset. Add stiffeners behind connectors.", outline: rect(80, 20),
    thumbnail: {layers: 2, bends: [[[40, 0], [40, 20]]], regions: [{points: rect(80, 20), flex: true}]},
    needs: [...BOARD, "WaffleRigidFlex", "WaffleFabPresets", "WaffleFabPresetsJLCPCB"],
    build: ctx => {
      const {project, pcb} = base(ctx), RF = globalThis.WaffleRigidFlex, FP = globalThis.WaffleFabPresets;
      if (!RF || !FP) throw Error("The flexible circuit template needs the rigid-flex and fab preset modules.");
      pcb.name = "Flexible circuit 80×20"; pcb.outline = rect(80, 20); stack(pcb, 2);
      // JLCPCB asks for 12x the 0.104 mm stack on a static 2-layer bend; 2 mm leaves room for a stiffer build.
      RF.addBend(pcb, {a: [40, 0], b: [40, 20], angle: 90, radius: 2, name: "Bend 1"});
      FP.apply(project, pcb, "jlcpcb-2l-fpc");
      return project;
    }});

  function find(id) {
    const t = TEMPLATES.find(x => x.id === id);
    if (!t) throw Error("Unknown template " + id + ". Choose one of: " + TEMPLATES.map(x => x.id).join(", ") + ".");
    return t;
  }
  // The unvalidated project, built synchronously from the modules already loaded: build() loads a template's
  // needs and the starter library first, and the headless server (open_project create) loads them up front.
  const make = (id, ctx = {}) => find(id).build({...ctx, starter: ctx.starter === true ? globalThis.WaffleStarterLibrary?.defs() || null : ctx.starter});
  async function build(id, ctx = {}) {
    const t = find(id), L = globalThis.WaffleLazy;
    if (L && t.needs.length) await L.need(t.needs.filter(n => globalThis[n] == null));
    if (L && ctx.starter === true && !globalThis.WaffleStarterLibrary) await L.need("WaffleStarterLibrary");
    const project = make(id, ctx);
    if (L?.validatorsFor) await L.need(L.validatorsFor(project));
    A().validate(project);
    return project;
  }
  async function preview(id) { return TEMPLATES.find(t => t.id === id)?.thumbnail ?? null; }
  return Object.freeze({list, build, make, register, preview, base});
})();
