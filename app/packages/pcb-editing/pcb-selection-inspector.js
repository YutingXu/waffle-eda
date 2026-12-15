"use strict";

// Selection Properties for both editors: Locked, multi-object editing with <varies> and kind
// chips; on boards also side, copper fields, the rule clamp, Find Similar and snap. Pulled in by
// the first selected object, after the host and model are ready. One implementation serves sheets
// and boards, so a schematic multi-selection edits the same way a board one does.
globalThis.WafflePCBSelectionInspector = (() => {
  // Plural kind names for schematic objects (boards use pcb-edit's LABELS).
  const SCH_LABELS = {part: "Components", wire: "Wires", bus: "Buses", busentry: "Bus entries", netlabel: "Net labels", power: "Power ports",
    port: "Ports", offsheet: "Off sheet connectors", junction: "Junctions", sheetsymbol: "Sheet symbols", sheetentry: "Sheet entries",
    label: "Texts", note: "Notes", textframe: "Text frames", frame: "Frames", noerc: "No ERC markers", graphic: "Graphics", image: "Images", imageMarkup: "Image annotations",
    compilemask: "Compile masks", blanket: "Blankets", directive: "Directives", harnessconnector: "Harness connectors", signalharness: "Signal harnesses"};
  function install(ctx, {el, button, isBottom, LABELS, plural, guardLocked, changeSnap}) {
    const {isLocked, applyLock, lockPlan, applyFlip, flipPlan, unionOf, sharedFields, applyField, ruleCheck, VARIES, similarProps, findSimilar, snapPrefs} = globalThis.WafflePCBEdit;
    const isKeepout = i => globalThis.WafflePCBAppearance.isKeepout(i);
    const renderKeepoutRestrictions = (parent, items) => WaffleNavCommon.renderKeepoutRestrictions(
      parent, items, (key, on) => ctx.edit(() => globalThis.WafflePCBAppearance.toggleKeepoutBit(items, key, on), undefined, items), {doc: parent.ownerDocument}
    );
    // ---------- Properties
    // Locked is a switch: it applies at once. A mixed selection shows it off until every object is locked.
    function lockToggle(parent, items) {
      const all = items.every(isLocked), some = items.some(isLocked);
      const box = WaffleNavCommon.appendSwitchRow(parent, "Locked", all, on => { const ids = items.map(i => i.id); ctx.edit(() => applyLock(ctx.doc(), lockPlan(ctx.doc(), ids, on)), undefined, items); });
      box.indeterminate = some && !all; return box;
    }
    const kindLabel = kind => (ctx.pcb() ? LABELS[kind] : SCH_LABELS[kind]) || kind;
    // group(key) (editor.js): the named Properties group a row belongs to; without it every row stays in the object's section.
    function inspectItem(section, item, group = /** @param {string} _key */ _key => section) {
      const ui = globalThis.WaffleNavHost.ui;
      const footprint = i => !!(ctx.pcb() && i.kind === "part" && globalThis.WafflePCBAppearance.placedFootprint(ctx.defs(), i));
      const placed = footprint(item), at = placed ? group("Placement") : section;
      let side = isBottom(item) ? "Bottom" : "Top", sides = null;
      if (placed) {
        const go = () => {
          const doc = ctx.doc(); let changed = [], library = [];
          ctx.edit(() => {
            const plan = flipPlan(doc, ctx.defs(), [item.id], {about:"each"}), parts = applyFlip(doc, ctx.project(), plan, ctx.defs());
            changed = parts.concat(ctx.afterFlip?.(parts.map(p => p.id)) || []); library = plan.library;
          }, undefined, () => [{doc, items:changed, library}]);
        };
        // Side: a segmented control (docs/ui-library.md › Segmented controls). Changing side moves a placed
        // part: locked parts ask first, as drag and nudge do, and the pressed segment stays until the flip.
        const row = el("div", null, "ui-prop-row");
        sides = el("div", null, "ui-segmented");
        sides.setAttribute("role", "group"); sides.setAttribute("aria-label", "Side");
        for (const v of ["Top", "Bottom"]) {
          const b = el("button", v, "ui-segment"); b.type = "button"; b.value = v; b.setAttribute("aria-pressed", String(v === side));
          b.onclick = () => { if (v !== side && guardLocked([item.id], "Flip", go)) go(); };
          sides.append(b);
        }
        row.append(el("span", "Side"), sides); at.append(row);
      }
      // The form serves the next object of its kind (Properties in editor.js, showForm): the switch and the side
      // then show that object and act on it. A part without a footprint has no side: a form of its own. A
      // graphic, a polygon and a text bring only the switch, keep-out or not; a keep-out drawn as a track has
      // rows that a track has not: those are built for each object. A pad's rows below say which pads they serve.
      const own = [item], lock = item.kind !== "track" || isKeepout(item) ? lockToggle(at, own) : null;
      const drawn = item.kind === "graphic" || item.kind === "polygon" || item.kind === "label";
      if (drawn || item.kind === "via" || item.kind === "part" || item.kind === "pad" || item.kind === "track" && !isKeepout(item)) ui.rebinds?.({free: "*", can: next => (drawn || !isKeepout(next)) && !unionOf(next) && footprint(next) === placed,
        to(next) {
          item = own[0] = next;
          if (lock) { lock.checked = isLocked(next); lock.indeterminate = false; }
          if (sides) { side = isBottom(next) ? "Bottom" : "Top"; for (const b of sides.children) b.setAttribute("aria-pressed", String(b.value === side)); }
        }});
      if (unionOf(item)) {
        const u = unionOf(item);
        ui.row(section, "Union", ctx.doc().items.filter(i => unionOf(i) === u).length + " objects");
      }
      if ((item.kind === "track" && !isKeepout(item)) || item.kind === "pad" || item.kind === "via") copperFields(section, item, group);
    }
    function copperFields(s, item, group) {
      const {field, row} = globalThis.WaffleNavHost.ui, {inspect, info, len} = ctx;
      const edit = fn => ctx.edit(fn, undefined, [item]);
      const d = ctx.doc(), defs = ctx.defs(), project = ctx.project(), rebinds = globalThis.WaffleNavHost.ui.rebinds;
      let selVer = ctx.selectionVersion?.();
      const unitLabel = name => name + " (" + ctx.unit() + ")";
      if(item.kind==="track" && !isKeepout(item)){
        // Track: Net, Layer, Width and Locked; the mask openings in their own group.
        const outer=i=>i.layer==="Top" || i.layer==="Bottom", masked=outer(item), own=[item];
        field(s,"Net",item.net||"",v=>edit(()=>item.net=v),{allowEmpty:true,key:"net"});
        const onLayer=field(s,"Layer",item.layer||"Top",v=>edit(()=>item.layer=v),{values:ctx.layers()});
        field(s,unitLabel("Width"),item.width,v=>{
          const changed = item.width !== v;
          const accepted = edit(() => item.width = v);
          if (changed && accepted !== false && !item.locked && item.width === v) {
            const sameSel = ctx.doc() === d && (selVer == null || ctx.selectionVersion?.() === selVer);
            const args = sameSel ? {width:v} : {width:v, ids:[item.id], ...(ctx.doc() !== d ? {documentId:d.id} : {})};
            globalThis.WaffleMacros?.recordCurrent("butter.macros.set-track-width", args, {changed:1}, "write");
          }
          return accepted;
        },{length:true,min:.001,key:"width"});
        const lock=lockToggle(s, own);
        // The form serves another track whose net, width, layer, path, lock and mask openings differ (Properties
        // in editor.js, showForm): the fields that show one of those are given its value. The mask openings are
        // offered on the outer layers only, so a track of the other sort is built its own form. (A curved
        // track's curve is the drawing module's to show; nothing here reads it.)
        rebinds?.({free:["net","width","layer","points","arc","locked","maskExpansion","pasteExpansion"],can:next=>outer(next)===masked&&[...onLayer.options].some(o=>o.value===(next.layer||"Top")),
          to(next){item=own[0]=next;selVer=ctx.selectionVersion?.();onLayer._show(next.layer||"Top");lock.checked=isLocked(next);lock.indeterminate=false;}});
        if(masked){
          const mask=group("Mask expansion");
          for(const [key,label] of [["maskExpansion","Solder mask"],["pasteExpansion","Paste mask"]]){
            const input=field(mask,label,item[key],v=>edit(()=>{if(v==null)delete item[key];else item[key]=v;}),{length:true,allowEmpty:true,key});
            input.setAttribute("aria-label",unitLabel(label+" expansion"));
            input.placeholder="Covered";
            input.title="Blank leaves the track covered. Zero opens the copper width. A signed length expands or contracts each edge.";
          }
        }
      }
      if(item.kind==="via"||item.kind==="pad")field(s,"Net",item.net||"",v=>edit(()=>item.net=v),{allowEmpty:true,key:"net"});
      if(item.kind==="pad"){
        const shown=padFields(s,()=>item,edit,unitLabel);
        // The form serves another pad whose openings are made the same (Properties in editor.js, showForm): the
        // switches show its paste and plating, and the fields act on it.
        rebinds?.({free:"*",can:next=>shown.serves(next),to(next){item=next;shown.show(next);}});
      }
      if(item.kind!=="via")return;
      const VS=globalThis.WaffleViaStack;
      // The form serves another via that differs in where it is, its net and its lock (Properties in editor.js, showForm).
      rebinds?.({free:["x","y","net","locked"],to(next){item=next;}});
      if(!VS){
        field(s,unitLabel("Diameter"),item.diameter,v=>{if(v<=item.drill){info("Diameter must exceed drill size.");inspect();return;}edit(()=>item.diameter=v);},{length:true,min:.001,key:"diameter"});
        field(s,unitLabel("Drill"),item.drill,v=>{if(v>=item.diameter){info("Drill size must be smaller than the diameter.");inspect();return;}edit(()=>item.drill=v);},{length:true,min:.001,key:"drill"});
        return;
      }
      viaStackSection(s,item,VS);
    }
    // A pad's mask and paste openings and its plating, in place (blank follows the design rules). pad() is the
    // pad shown. Returns which pads the rows serve (those with the same rows) and how they show another.
    function padFields(s,pad,edit,unitLabel){
      const {field}=globalThis.WaffleNavHost.ui,item=pad(),smd=!(item.drill>0),outer=item.layer==="Top"||item.layer==="Bottom",paste=smd&&outer&&!item.noPaste,first=s.lastChild;
      const expansion=(key,label,title)=>{
        const input=field(s,unitLabel(label),item[key],v=>edit(()=>{const item=pad();if(v==null)delete item[key];else item[key]=v;}),{length:true,allowEmpty:true,key});
        input.placeholder="Rule";input.title=title;
      };
      expansion("maskExpansion","Mask expand","Blank follows the solder mask rule. A signed length grows or shrinks the opening on each edge.");
      let plated=null;
      if(smd&&outer){
        WaffleNavCommon.appendSwitchRow(s,"Paste",!item.noPaste,on=>edit(()=>{const item=pad();if(on)delete item.noPaste;else item.noPaste=true;}));
        if(!item.noPaste)expansion("pasteExpansion","Paste expand","Blank follows the paste mask rule. A signed length grows or shrinks the stencil opening on each edge.");
      }
      if(!smd)plated=WaffleNavCommon.appendSwitchRow(s,"Plated",item.plated!==false,on=>edit(()=>{const item=pad();if(on)delete item.plated;else item.plated=false;}));
      // After the pad's size and hole (the board drawing adds those when the fields land in the section).
      const rows=[];for(let n=first?first.nextSibling:s.firstChild;n;n=n.nextSibling)rows.push(n);
      queueMicrotask(()=>{const host=rows[0]?.parentElement;if(host)host.append(...rows);});
      // (Pads of the same rows have the same paste: the switch stands.)
      return {
        serves:next=>!(next.drill>0)===smd&&(next.layer==="Top"||next.layer==="Bottom")===outer&&(smd&&outer&&!next.noPaste)===paste,
        show(next){if(plated)plated.checked=next.plated!==false;}
      };
    }
    // The via's whole construction in place, as Altium's via Properties: template, span, lands, drill,
    // protection and back-drill. Each change is one undo step and detaches the via from its template, as
    // the Via Stack dialog does; Cross-section… keeps the drawing and the per-layer land shapes.
    function viaStackSection(itemSection,item,VS){
      const {field,row,section}=globalThis.WaffleNavHost.ui,{inspect,info}=ctx;
      const d=ctx.doc(),defs=ctx.defs(),project=ctx.project(),keys=VS.keysOf(d,item,defs),mode=VS.modeOf(item);
      // Its own section after the via's: the fields may be built in a fragment that lands in the via's section.
      const s=section(itemSection,"Via Stack");s.classList.add("pcb-via-stack");
      queueMicrotask(()=>{const host=s.parentElement?.closest(".inspect-section");if(host)host.after(s);});
      const unitLabel=name=>name+" ("+ctx.unit()+")";
      const change=fn=>ctx.edit(()=>{fn();delete item.template;if(VS.modeOf(item)!=="simple")VS.sync(item,VS.keysOf(d,item,defs));},undefined,[item]);
      const check=(label,on,set)=>WaffleNavCommon.appendSwitchRow(s,label,!!on,set);
      // Template.
      const templates=VS.templates(d,project);
      const tpl=field(s,"Template",item.template&&VS.find(d,item.template,project)?item.template:"",v=>{const t=VS.find(d,v,project);ctx.edit(()=>{if(!t){delete item.template;return;}VS.applyTemplate(item,t);if(VS.modeOf(item)!=="simple")VS.sync(item,VS.keysOf(d,item,defs));},undefined,[item]);},
        {values:[["","— None —"],...templates.map(t=>[t.id,t.name+(t.source==="builtin"?" (stock)":"")])]});
      tpl.setAttribute("aria-label","Via template");
      // Span.
      const [a,b]=VS.spanOf(item),layers=[...keys,...[a,b].filter(k=>!keys.includes(k))];
      const setSpan=(from,to)=>{
        if(from===to){info("A via spans two different layers.");inspect();return;}
        change(()=>{if(from===keys[0]&&to===keys.at(-1)){delete item.fromLayer;delete item.toLayer;}else{item.fromLayer=from;item.toLayer=to;}if(VS.modeOf(item)!=="simple")VS.setMode(item,VS.modeOf(item),keys);});
      };
      field(s,"From layer",a,v=>setSpan(v,b),{values:layers});
      field(s,"To layer",b,v=>setSpan(a,v),{values:layers});
      check("Laser µvia",VS.isMicrovia(item,keys),on=>change(()=>{item.microvia=on;}));
      // Lands: one size, or a size per layer (top, middle and bottom, or every layer).
      // Long mode names (Altium's), so a select rather than a segmented control.
      field(s,"Pad stack",mode,m=>{if(VS.modeOf(item)!==m)change(()=>VS.setMode(item,m,keys));},{values:VS.MODES});
      if(mode==="simple"){
        field(s,unitLabel("Diameter"),item.diameter,v=>{if(v<=item.drill){info("Diameter must exceed drill size.");inspect();return;}change(()=>{item.diameter=v;});},{length:true,min:.001,key:"diameter"});
        field(s,"Shape",item.shape||"round",v=>change(()=>{if(v==="round")delete item.shape;else item.shape=v;}),{values:VS.SHAPES});
      }else{
        const span=keys.filter(k=>VS.inSpan(item,k));
        const rows=mode==="tmb"?[["Top","Top"],["Mid","Middle"],["Bottom","Bottom"]].filter(([k])=>k!=="Mid"||span.length>2):span.map(k=>[k,k]);
        for(const [k,label] of rows){
          const layer=mode!=="tmb"?k:k==="Top"?span[0]:k==="Bottom"?span.at(-1):span[1];
          if(layer&&VS.backdrilled(item,layer)){row(s,"Land · "+label,"Removed by back-drill");continue;}
          field(s,unitLabel("Land · "+label),item.padStack?.[k]?.diameter??item.diameter,v=>{if(v<=item.drill){info("A land must exceed the drill size.");inspect();return;}change(()=>{item.padStack[k]={...item.padStack[k],diameter:v};});},{length:true,min:.001});
        }
      }
      field(s,unitLabel("Drill"),item.drill,v=>{if(v>=VS.minDiameter(item,keys)){info("Drill size must be smaller than the smallest land.");inspect();return;}change(()=>{item.drill=v;});},{length:true,min:.001,key:"drill"});
      // Protection (IPC-4761) and the mask on each side.
      const ipc=VS.IPC[item.ipc4761]||VS.IPC.none;
      field(s,"IPC-4761",ipc.id,v=>change(()=>{if(v==="none"){delete item.ipc4761;delete item.ipcSides;}else item.ipc4761=v;}),{values:Object.values(VS.IPC).map(t=>[t.id,t.label])});
      if(ipc.sided)field(s,"Applies to",item.ipcSides||"both",v=>change(()=>{item.ipcSides=v;}),{values:[["both","Both sides (-b)"],["top","Top only (-a)"],["bottom","Bottom only (-a)"]]});
      for(const side of ["top","bottom"]){
        const t=item.tent?.[side],covered=ipc.covered&&(!ipc.sided||(item.ipcSides||"both")==="both"||item.ipcSides===side);
        const sel=field(s,side==="top"?"Top mask":"Bottom mask",typeof t==="boolean"?(t?"tented":"open"):"",v=>change(()=>{item.tent={...(item.tent||{})};if(!v)delete item.tent[side];else item.tent[side]=v==="tented";if(!Object.keys(item.tent).length)delete item.tent;}),
          {values:[["","Output default"],["tented","Tented"],["open","Open"]]});
        if(covered){sel.disabled=true;sel.title="IPC-4761 "+VS.ipcCode(item)+" covers this side";}
      }
      check("Via-in-pad",item.viaInPad,on=>change(()=>{if(on)item.viaInPad=true;else delete item.viaInPad;}));
      // Back-drill (supports top, bottom, or both sides).
      const bds = VS.backdrillsOf(item);
      for (const side of ["top", "bottom"]) {
        const cur = bds.find(b => b.side === side) || null;
        const label = side === "top" ? "Back-drill top" : "Back-drill bottom";
        const defaultStop = VS.defaultBackdrillStop(keys, side);
        check(label, !!cur, on => change(() => {VS.setBackdrillSide(item, side, on ? {toLayer:defaultStop, stubMax:.2} : null);}));
        if (cur) {
          const setSide = patch => change(() => VS.patchBackdrillSide(item, side, patch, defaultStop));
          const stopValues = keys.includes(cur.toLayer) ? keys : [...keys, [cur.toLayer, cur.toLayer + " (not in stack)"]];
          field(s, (side === "top" ? "Top" : "Bottom") + " keep to", cur.toLayer, v => setSide({toLayer:v}), {values:stopValues});
          field(s, unitLabel((side === "top" ? "Top" : "Bottom") + " max stub"), cur.stubMax ?? .2, v => setSide({stubMax:v}), {length:true, min:0});
          field(s, unitLabel((side === "top" ? "Top" : "Bottom") + " tool ⌀"), cur.diameter ?? null, v => setSide({diameter:v}), {length:true, min:.001, allowEmpty:true}).placeholder = "Drill + oversize";
        }
      }
      // What the fab will see: rings, aspect ratio and any problem, under the values. The smallest ring allowed
      // follows the via's net (a rule may name it): the verdict is kept for each smallest ring, and which ring a
      // net has is kept for each net the form has shown (VS.ringRule asks the rules as validate does).
      const verdicts=new Map(),rings=new Map(),said=[];
      const verdict=()=>{
        const net=item.net||"";let ring=rings.get(net);
        if(ring===undefined)rings.set(net,ring=VS.ringRule?VS.ringRule(item,d,{project}):net);
        let v=verdicts.get(ring);
        if(!v){
          const r=VS.validate(item,d,{defs,project}),bad=r.messages.filter(m=>m.level!=="info");
          v=bad.length?{bad}:{rings:(r.rings.filter(x=>x.ring!=null).map(x=>ctx.len(x.ring)).join(" · ")||"—")+(Number.isFinite(r.aspect)?" · "+r.aspect.toFixed(1)+":1":"")};
          v.reads=JSON.stringify(v);verdicts.set(ring,v);
        }
        return v;
      };
      const say=v=>{
        for(const n of said)n.remove();said.length=0;
        const made=document.createDocumentFragment();
        if(v.bad)for(const m of v.bad)made.append(el("p",m.text,m.level==="error"?"side-note ui-prop-error":"side-note"));
        else row(made,"Rings",v.rings);
        said.push(...made.childNodes);more.before(made);
      };
      const more=globalThis.WaffleNavHost.ui.button("Cross-section…",()=>globalThis.WaffleNavHost.act("viaStack"));more.title="The via drawn through the layer stack, with a land shape per layer";s.append(more);
      let shown=verdict();say(shown);
      // The form serves another via of the same construction (Properties in editor.js, showForm): where it is,
      // its net and its lock may differ, and of those this section shows only what the net makes of the rings.
      globalThis.WaffleNavHost.ui.rebinds?.({free:["x","y","net","locked"],to(next){item=next;const v=verdict();if(v.reads!==shown.reads)say(v);shown=v;}});
    }
    function inspectMulti(panel, section) {
      const d = ctx.doc(), ids = ctx.selection(), info = sharedFields(d, ids, ctx.selectedItems?.()), selVer = ctx.selectionVersion?.();
      const allKeepout = ctx.pcb() && info.items.length > 1 && info.items.every(isKeepout);
      if (info.kinds.size > 1 && !allKeepout) {
        // Kind chips: narrow the selection to one kind, as Altium's selection filter chips.
        const chips = el("div", null, "ui-chips pcb-edit-chips"); chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Narrow selection to one kind");
        for (const [kind, n] of info.kinds) chips.append(button(kindLabel(kind) + " (" + n + ")", () => ctx.select((info.byKind?.get(kind) || info.items.filter(i => i.kind === kind)).map(i => i.id)), "ui-chip pcb-edit-chip"));
        section.append(chips);
        if (!info.fields.length) {
          lockToggle(section, info.items);
          return true;
        }
      }
      const s = info.kinds.size > 1 && !allKeepout ? section : globalThis.WaffleNavHost.ui.section(panel, (allKeepout ? "Keep-outs" : kindLabel(info.kind)) + " · " + info.items.length);
      const apply = (key, value, values) => {
        const touched = new Set(info.items), library = [];
        const macros = info.kind === "track" && !allKeepout && key === "width" && globalThis.WaffleMacros;
        const before = macros ? new Map(info.items.map(item => [item.id, item.width])) : null;
        const accepted = ctx.edit(() => applyField(d, ctx.project(), ids, key, value, ctx.defs(), {values, touched, library}), undefined,
          () => [{doc:d, items:touched, library}]);
        if (macros && accepted !== false) {
          const unlocked = info.items.filter(item => !item.locked);
          const groups = new Map();
          for (const item of unlocked) if (item.width !== before.get(item.id)) {
            if (!groups.has(item.width)) groups.set(item.width, []);
            groups.get(item.width).push(item.id);
          }
          for (const [width, changed] of groups) {
            const sameSel = ctx.doc() === d && (selVer == null || ctx.selectionVersion?.() === selVer);
            const wholeSelection = sameSel && groups.size === 1 && unlocked.length === info.items.length &&
              unlocked.every(item => item.width === width);
            const args = wholeSelection ? {width} : {width, ids:changed, ...(ctx.doc() !== d ? {documentId:d.id} : {})};
            macros.recordCurrent("butter.macros.set-track-width", args, {changed:changed.length}, "write");
          }
        }
      };
      const commit = (key, value) => {
        // Side and rotation move placed parts: locked parts refuse edits in place.
        if ((key === "side" || key === "angle") && !guardLocked(ids, key === "side" ? "Flip" : "Rotate")) { ctx.inspect(); return; }
        const chk = ruleCheck(ctx.doc(), ctx.project(), ids, key, value);
        if (chk.issues.length) ruleDialog(chk, () => apply(key, value), () => apply(key, value, chk.values)); else apply(key, value);
      };
      for (const f of info.fields) {
        if (!ctx.pcb() && (f.type === "side" || f.type === "layer" || f.type === "anylayer" || f.type === "keepout" || f.type === "cutoutlayer")) continue;
        if (f.type === "bool") {
          if (f.key === "locked") {
            if (allKeepout) renderKeepoutRestrictions(s, info.items);
            lockToggle(s, info.items);
            continue;
          }
          const mixed = f.value === VARIES;
          const box = WaffleNavCommon.appendSwitchRow(s, f.label, !mixed && !!f.value, on => commit(f.key, on));
          box.indeterminate = mixed;
          continue;
        }
        const l = el("label", null, "ui-prop-row"), mixed = f.value === VARIES;
        let input, unit = "";
        if (f.type === "select") {
          input = el("select", null, "ui-field");
          if (mixed) input.add(new Option("<varies>", "__varies__"));
          for (const [v, text] of f.options || []) input.add(new Option(text, v));
          input.value = mixed ? "__varies__" : String(f.value ?? "");
          input.onchange = () => { if (input.value !== "__varies__") commit(f.key, input.value); };
        } else if (f.type === "color") {
          input = el("input", null, "ui-color-well"); input.type = "color";
          input.value = !mixed && /^#[0-9a-f]{6}$/i.test(f.value) ? f.value : "#ffffff";
          input.onchange = () => commit(f.key, input.value);
        } else if (f.type === "layer" || f.type === "cutoutlayer" || f.type === "anylayer" || f.type === "side" || f.type === "keepout") {
          input = el("select", null, "ui-field");
          const values = f.type === "side" ? ["Top", "Bottom"]
            : f.type === "keepout" ? [...new Set(["Keepout", ...ctx.layers(), ...info.items.map(i => i.layer).filter(l => l && !/^keep-?out/i.test(l))])]
            : f.type === "cutoutlayer" ? [...new Set([...ctx.layers(), "Multi", ...info.items.map(i => i.layer).filter(Boolean)])]
            : f.type === "layer" ? ctx.layers()
            : [...new Set([...ctx.layers(), "Silk", "Bottom silk", "Mechanical", ...info.items.map(i => i.layer).filter(Boolean)])];
          if (mixed) input.add(new Option("<varies>", ""));
          for (const v of values) input.add(new Option(f.type === "keepout" && v === "Keepout" ? "All layers" : f.type === "cutoutlayer" && v === "Multi" ? "All copper layers" : ctx.layerName?.(v) || v, v));
          input.value = mixed ? "" : f.value;
          input.onchange = () => { if (input.value) commit(f.key, input.value); };
        } else {
          input = el("input", null, "ui-field"); input.type = "text"; input.autocomplete = "off"; input.spellcheck = false;
          if(f.type==="length" || f.type==="number") {
            const length=f.type==="length",numeric=length ? ctx.unit() : f.key==="angle" || f.key==="slotAngle" ? "deg" : "";
            const allowNeg = f.key === "x" || f.key === "y";
            const allowZero = f.key === "slotLength";
            input.inputMode="decimal";
            globalThis.WaffleLazy?.numericField?.(input,{unit:numeric,storageUnit:length?"mm":numeric,nanometres:length,min:length ? (allowNeg ? undefined : allowZero ? 0 : .000001) : undefined,optional:allowZero});
            unit = numeric === "deg" ? "°" : numeric;
          }
          input.placeholder = mixed ? "<varies>" : f.key === "slotLength" ? "Round" : "";
          input.value = mixed || f.value == null || (f.key === "slotLength" && f.value === 0) ? "" : String(f.type === "length" && ctx.unitValue ? ctx.unitValue(f.value) : f.value);
          input.onchange = () => {
            const t = input.value.trim();
            if (f.type === "text") { commit(f.key, t); return; }
            if (!t) {
              if (f.key === "slotLength") commit(f.key, 0);
              return;
            }
            const v = f.type === "length" ? ctx.parseLength(t) : Number(t);
            const allowNeg = f.key === "x" || f.key === "y";
            if (!Number.isFinite(v) || f.type === "length" && !allowNeg && (f.key === "slotLength" ? v < 0 : v <= 0)) { ctx.info("Enter a length such as 0.25mm or 10mil."); input.value = ""; return; }
            commit(f.key, v);
          };
        }
        input.setAttribute("aria-label", f.label);
        // The unit sits inside the field (docs/ui-library.md › Property rows).
        l.append(el("span", unit ? f.label.replace(/ \([^()]{1,4}\)$/, "") : f.label), unit ? WaffleNavCommon.measure(input, unit) : input); s.append(l);
      }
      return true;
    }
    // Warn before a multi-edit breaks design rules; offer to clamp each object to its rule.
    function ruleDialog(chk, anyway, clamp) {
      const dlg = el("dialog", null, "ui-dialog message-dialog pcb-edit-rules"); dlg.setAttribute("aria-label", "Design rule check");
      const first = chk.issues[0], n = new Set(chk.issues.map(i => i.id)).size;
      const title = el("h2", "Below design rules", "ui-dialog-title");
      const body = el("p", plural(n, "object") + " would break " + (first.rule ? "the " + first.rule + " rule" : "a design rule") + ": " + first.what + " " + ctx.len(first.actual) + (first.limit === "min" ? " is below the minimum " : " is above the maximum ") + ctx.len(first.required) + (chk.issues.length > 1 ? " (and " + plural(chk.issues.length - 1, "more", "more") + ")" : "") + ".", "ui-dialog-body");
      const cancel = button("Cancel", () => { dlg.close(); ctx.inspect(); });
      const fit = button("Clamp to rules", () => { dlg.close(); clamp(); });
      const go = button("Apply anyway", () => { dlg.close(); anyway(); });
      const actions = el("div", null, "ui-dialog-actions");
      for (const action of [cancel, fit, go]) action.classList.add("ui-button");
      fit.dataset.variant = "primary";
      go.dataset.variant = "danger";
      actions.append(cancel, fit, go);
      dlg.append(title, body, actions);
      document.body.append(dlg);
      dlg.addEventListener("close", () => dlg.remove(), {once: true});
      globalThis.WaffleShell?.adoptDialog?.(dlg, {initialFocus: fit});
      dlg.showModal(); fit.focus();
    }
    // ---------- Find Similar (shared dialog; this adapter keeps board field semantics)
    function findSimilarDialog() {
      const d = ctx.doc(), defs = ctx.defs(), item = d.items.find(i => i.id === ctx.primary()) || d.items.find(i => ctx.selection().has(i.id));
      const fmt = p => typeof p.value === "number" && ["width", "diameter", "drill", "slotLength", "w", "h", "size"].includes(p.key) ? ctx.len(p.value) : typeof p.value === "boolean" ? (p.value ? "Yes" : "No") : String(p.value === "" ? "—" : p.value);
      globalThis.WaffleFindSimilarDialog.open(ctx, {
        kind: () => d.kind,
        item: () => item,
        fields: () => similarProps(d, defs, item).filter(p => p.key !== "kind").map(p => ({key: p.key, label: p.label, text: fmt(p)})),
        initial: p => p.key === "footprint" || p.key === "layer" && item.kind !== "track" ? "same" : "any",
        match: (choice, within) => findSimilar(d, defs, item, choice, {within, selectable: i => ctx.selectable(i)}),
        summary: ids => ids.length + " matching " + (LABELS[item.kind] || item.kind).toLowerCase() + ".",
        commit(ids, zoom) {
          ctx.select(ids, item.id);
          if (zoom) ctx.zoomTo?.(ids);
          ctx.info(ids.length + " similar objects selected. Edit them together in Properties.");
        },
      });
    }

    // ---------- snap popover (status bar)
    function snapPopover(anchor) {
      const old = document.querySelector(".pcb-edit-snap-pop");
      old?.dispatchEvent(new Event("dismiss-snap"));
      const pop = el("div", null, "pcb-edit-snap-pop ui-popover"); pop.setAttribute("role", "dialog"); pop.setAttribute("aria-label", "Snap options");
      pop.dataset.anchor = "bottom";
      const row = (key, label) => { const l = el("label", null, "pcb-edit-check"), b = el("input", null, "ui-checkbox"); b.type = "checkbox"; b.checked = snapPrefs[key]; b.onchange = () => { changeSnap(key, b.checked); if (key === "grid") ctx.setGridSnap?.(b.checked); }; l.append(b, el("span", " " + label)); pop.append(l); return b; };
      pop.append(el("strong", "Snap"));
      row("grid", "Snap to grid");
      const objects = row("objects", "Snap to objects");
      const K = globalThis.WaffleKeymap, key = K?.hintKey("snap-object", "pcb");
      if (key) {
        const badge = WaffleShortcut.render(key, {variant:"inline"});
        badge.setAttribute("aria-hidden", "true");
        objects.nextElementSibling.append(" ", badge);
      }
      globalThis.WaffleNavCommon?.shortcutTitle(objects, "Snap to objects", key);
      pop.append(el("small", "Object hotspots"));
      row("pads", "Pad centres"); row("vias", "Via centres"); row("tracks", "Track vertices"); row("outline", "Board outline vertices");
      const r = el("label", null, "pcb-edit-check"), n = el("input", null, "ui-field"); n.type = "number"; n.min = "2"; n.max = "40"; n.value = String(snapPrefs.radius); n.setAttribute("aria-label", "Snap distance in pixels");
      n.onchange = () => {changeSnap("radius", n.value); n.value = String(snapPrefs.radius);}; r.append(el("span", "Distance (px) "), n); pop.append(r);
      document.body.append(pop);
      const b = anchor?.getBoundingClientRect?.(); if (b) { pop.style.left = Math.max(4, b.left) + "px"; pop.style.bottom = (innerHeight - b.top + 6) + "px"; globalThis.WaffleWorkbench?.fitMenu?.(pop); }
      const listeners = new AbortController(), surface = globalThis.WaffleSurfaceMotion;
      function close(instant = false) {
        listeners.abort();
        if (surface) surface.popover(pop, false, {instant, done:() => pop.remove()});
        else pop.remove();
      }
      document.addEventListener("pointerdown", e => {
        if (!pop.contains(e.target) && e.target !== anchor) close();
      }, {capture:true, signal:listeners.signal});
      pop.addEventListener("dismiss-snap", () => close(true), {once:true});
      pop.addEventListener("keydown", e => { if (e.key === "Escape") { close(); anchor?.focus?.(); } });
      pop.querySelector("input")?.focus();
      surface?.popover(pop, true, {instant:!!old});
    }
    return {inspectItem, inspectMulti, findSimilarDialog, snapPopover};
  }
  return {install};
})();
