"use strict";
globalThis.WaffleEasyEDAStandardWriter = (() => {
  // Layer numbers and the 10-mil unit are the importer's (import-easyeda.js), read when a file is written.
  const tables=()=>WaffleEasyEDAImport.tables;
  const layerNames={1:"TopLayer",2:"BottomLayer",3:"TopSilkLayer",4:"BottomSilkLayer",5:"TopPasteMaskLayer",6:"BottomPasteMaskLayer",7:"TopSolderMaskLayer",8:"BottomSolderMaskLayer",10:"BoardOutLine",11:"Multi-Layer",12:"Document",13:"Mechanical 13",14:"Mechanical 14",15:"Mechanical"};
  const colors={1:"#FF0000",2:"#0000FF",3:"#FFCC00",4:"#66CC33",10:"#CC00CC"};
  const electric={0:1,1:3,2:2,4:0,7:4};
  const loc=o=>[o.x,o.y];
  const DELIM_RE=/#@\$|\^\^|[~`\r\n\u0001\u0002]/g;
  const isBusName=s=>!!(globalThis.WaffleSchObjects?.isBus?.(s) || globalThis.WaffleSchSemantics?.isBus?.(s));
  const cleanNetStr=v=>{
    let s=v.replace(DELIM_RE,"_").trim();
    if(!s)s="NET";
    if(!isBusName(v) && isBusName(s))s=s.replace(/[{}[\]]/g,"_");
    return s;
  };
  // Project-wide bijective net-name sanitizer so distinct nets with reserved delimiters never collide and short,
  // and active-low names like ~{RESET} never turn into bus-group syntax on schematic re-import.
  function netSanitizer(docs,defs) {
    const raw=new Set(), map=new Map(), taken=new Set();
    const note=v=>{if(typeof v==="string" && v)raw.add(v);};
    for(const d of docs)for(const i of d.items || []){
      note(i.net);
      if(i.kind==="netlabel" || i.kind==="power" || i.kind==="port" || i.kind==="offsheet" || i.kind==="offsheetconnector")note(i.text);
      if(i.kind==="sheetsymbol")for(const e of i.entries || [])note(e.name);
      if(i.pinNets)for(const v of Object.values(i.pinNets))note(v);
      if(d.kind==="pcb" && i.kind==="part")for(const p of Waffle.placedFootprint(defs,i,d)?.pads || [])note(p.net);
    }
    // Clean names reserve themselves first so they keep their exact name.
    for(const v of raw)if(!DELIM_RE.test(v)){DELIM_RE.lastIndex=0;map.set(v,v);taken.add(v);}else DELIM_RE.lastIndex=0;
    for(const v of [...raw].sort())if(!map.has(v)){
      const base=cleanNetStr(v);let out=base;
      for(let k=2;taken.has(out) || (!isBusName(v) && isBusName(out));k++)out=base+"_"+k;
      map.set(v,out);taken.add(out);
    }
    return map;
  }
  // maskPlan: the export's compile-mask plan (WaffleSchObjects.maskedExport).
  function documentFile(c,d,maskPlan,netMap) {
    const pcb=d.kind==="pcb", source=c.source(d), old=source?.data;
    const canvas=old?.canvas || (pcb ? "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~0.5~mil~1~45~visible~0.5~0~0~0~yes" : "CA~1000~1000~#FFFFFF~yes~#CCCCCC~10~1000~1000~line~10~pixel~5~0~0");
    const fields=canvas.split("~"),ox=pcb ? Number(fields[16])||0 : 0,oy=pcb ? Number(fields[17])||0 : 0;
    const U=tables().U, n=x=>c.round(x/U), pt=p=>[c.round(p[0]/U+ox),c.round(p[1]/U+oy)];
    const points=ps=>ps.map(p=>pt(p).join(" ")).join(" "), path=ps=>ps.map((p,i)=>(i?"L ":"M ")+pt(p).join(" ")).join(" ");
    const out=[], usedLayers=new Set(), kept=new Set();
    // Standard has one layer, Mechanical, for the mechanical layers without one of their own.
    const spare=WaffleImportFormats.spareLayers([15],[d]);
    // A new shape takes a placeholder id. Once the original primitives kept verbatim are known, placeholders
    // become gge1, gge2… past the ids those hold, so a save does not depend on the ids the source used.
    let seq=0, owner=null;
    const id=()=>"\u0001"+(++seq)+"\u0002";
    const add=(kind,status,reason,count)=>c.add(kind,status,d,owner,reason,count);
    const clean=value=>{
      const v=String(value??""),s=v.replace(DELIM_RE," ");
      if(v!==s)add("Text delimiter","approximated","EasyEDA Standard reserves the original delimiter inside primitive fields.");
      return s;
    };
    const cleanNet=value=>{
      const v=String(value??"");if(!v)return "";
      const s=netMap?.get(v) ?? cleanNetStr(v);
      if(v!==s)add("Text delimiter","approximated","EasyEDA Standard reserves the original delimiter inside net names; renamed uniquely to prevent net shorting.");
      return s;
    };
    const row=(...args)=>args.join("~");
    function layer(name) {
      const l=tables().standardLayer(name) || spare.number(name);
      if(l)usedLayers.add(l);
      return l;
    }
    // paint: a text's own style (schPaint), which is drawn instead of the plain one.
    const ANCHOR={center:"middle",right:"end"}, BASELINE={middle:"middle",top:"hanging"}, sheetFont=(paint,size)=>[clean(paint?.family || "Arial"),c.round((paint?.size || size)/.35)+"pt"];
    const sheetText=(role,at,angle,value,size=1.27,show=true,paint)=>row("T",role,...pt(at),angle,"#000080",...sheetFont(paint,size),paint?.bold?"bold":"",paint?.italic?"italic":"",BASELINE[paint?.baseline] || "","comment",clean(value),show?1:0,ANCHOR[paint?.align] || "start",id(),0);
    // (A field without a style of its own is drawn upright, however its part is turned.)
    const fieldText=(role,item,at,value,show,paint)=>{
      if(paint?.caption && show)add("Shown parameter","dropped","EasyEDA Standard shows a part's value without its name.");
      return sheetText(role,at,paint?(item.angle || 0)+(paint.angle || 0):0,value,1.27,show,paint);
    };
    // A row with its object's lock, at the column of its kind.
    function withLock(text,table) {
      const end=text.search(/#@\$|\^\^/),head=(end<0?text:text.slice(0,end)).split("~"),at=table[head[0]];
      if(!at){add("Lock","dropped","EasyEDA Standard has no lock on this object.");return text;}
      for(let k=head.length;k<at;k++)head[k]="";
      head[at]=1;return head.join("~")+(end<0?"":text.slice(end));
    }
    // The parameters of a part: EasyEDA's own, then those of the part that do not take one of its names (the last one counts).
    const attributes=(own,given)=>{
      const pairs=Object.entries(own);
      for(const [k,v] of Object.entries(given || {}))if(typeof v==="string" || typeof v==="number"){
        if(!tables().partFields.has(k))pairs.push([k,v]);
        else if(String(v)!==String(own[k==="Value"?"value":k] ?? ""))add("Part parameter","dropped","EasyEDA Standard keeps the name "+JSON.stringify(k)+" for its own parameter.");
      }
      return pairs.flat().map(clean).join("`")+"`";
    };
    // strokeStyle 1 is dashed (EasyEDA Standard schematic file format).
    const poly=(ps,closed,fill,width,dash=false)=>row(closed?"PG":"PL",points(ps),"#880000",n(width ?? .254),+dash,fill?"#FFFFFF":"none",id(),0);
    function symbol(item,def) {
      const geo=Waffle.gate(def?.symbol,item,def); if(!geo)return null;
      const abs=p=>Waffle.world(p,item), unit=geo!==def.symbol && (Waffle.unitOf(item) || 1);
      const refs=item.ref+(unit?"."+unit:""), prefix=(def.prefix || "U")+"?"+(unit?"."+unit:"");
      const params=attributes({package:def.footprint?.name || def.footprintName || "",pre:prefix,spiceSymbolName:def.name,value:item.value ?? def.value ?? ""},{...def.parameters,...item.parameters});
      for(const k of Object.keys(item.paramShow || {}))if(item.paramShow[k])add("Shown parameter","dropped","EasyEDA Standard shows no parameter beside its part, only the designator and the value.");
      const sub=[row("LIB",...pt(loc(item)),params,item.angle || 0,0,id(),0,"","","","",item.excludeFromBOM?"no":"yes"),
        fieldText("P",item,abs(item.refAt || [-2.54,-2.54]),refs,item.showRef!==false,item.schPaint?.ref),
        fieldText("N",item,abs(item.valueAt || [-2.54,2.54]),item.value ?? def.value ?? "",item.showValue!==false,item.schPaint?.value)];
      const drawing=c.pinDrawing(geo,def);
      for(const sh of geo.shapes || []) {
        if(drawing.lines.has(sh))continue;
        if(sh.kind==="path" && sh.points?.length>1)sub.push(poly(sh.points.map(abs),sh.closed,sh.fill,sh.width));
        else if(sh.kind==="circle")sub.push(row("E",...pt(abs(loc(sh))),n(sh.r),n(sh.r),"#880000",n(sh.width || .254),0,sh.fill?"#FFFFFF":"none",id(),0));
        else if(sh.kind==="text")sub.push(sheetText("L",abs(loc(sh)),(sh.angle||0)+(item.angle||0),sh.text,sh.size,true,sh.schPaint));
        else {add("Symbol "+sh.kind,"dropped","Unsupported symbol artwork.");continue;}
        add("Symbol artwork","approximated","Geometry retained with EasyEDA schematic artwork styling.");
      }
      for(const pin of geo.pins || []) {
        const hot=pt(abs(loc(pin))),number=clean(pin.number),name=clean(pin.name);
        const type=electric[pin.electrical] ?? 0;
        const {inner,text,out,art,shows}=drawing.of.get(pin),dot=art.find(s=>s.kind==="circle"),clock=art.find(s=>s.kind==="path"),world=d=>Waffle.rotate(item.mirror?[-d[0],d[1]]:d,item.angle || 0);
        const [rx,ry]=out?world(out):[],angle=out?c.round((Math.atan2(-ry,rx)*180/Math.PI+360)%360):c.round((item.angle || 0)+(pin.angle || 0));
        const lead=inner?path([abs(loc(pin)),abs(inner)]):"M "+hot.join(" ")+" h 0";
        let nameText=row(+shows[0],...hot,angle,name,"start","","7pt"),numberText=row(+shows[1],...hot,angle,number,"end","","7pt");
        if(text) {
          // Standard writes placed symbols, so text reads upright: rightwards, or upwards on a vertical pin.
          const start=abs(text.start),end=abs(text.end),d=world(text.direction);
          const vertical=Math.abs(d[1])>.5,turn=vertical?270:0;
          nameText=row(+shows[0],...pt([start[0]-d[0]*.6,start[1]-d[1]*.6]),turn,name,(vertical?d[1]<0:d[0]>0)?"end":"start","","7pt");
          numberText=row(+shows[1],...pt([(start[0]+end[0])/2,(start[1]+end[1])/2]),turn,number,"middle","","7pt");
        }
        sub.push([row("P",pin.hidden?"0":"show",type,number,...hot,angle,id(),0),row(...hot),row(lead,"#880000"),
          nameText,numberText,row(+!!pin.inverted,...dot?pt(abs(loc(dot))):hot),row(+!!pin.clock,clock?path(clock.points.map(abs)):"")].join("^^"));
        add("Symbol pin",pin.electrical!=null && electric[pin.electrical]==null?"approximated":"kept",pin.electrical!=null && electric[pin.electrical]==null?"Electrical type mapped to unspecified.":undefined);
      }
      if(item.mirror)add("Symbol mirror","approximated","The displayed mirror is baked into the editable symbol geometry.");
      return sub.join("#@$");
    }
    function sheetItem(i,def) {
      if(i.kind==="part")return symbol(i,def);
      if(i.kind==="wire" || i.kind==="bus")return row(i.kind==="wire"?"W":"B",points(i.points),i.kind==="wire"?"#008800":"#000080",i.width?n(i.width):i.kind==="wire"?1:2,0,"none",id(),0);
      if(i.kind==="junction")return row("J",...pt(loc(i)),2.5,"#CC0000",id(),0);
      if(i.kind==="noerc")return row("O",...pt(loc(i)),id(),"","#33CC33",0);
      if(i.kind==="netlabel")return row("N",...pt(loc(i)),i.angle || 0,"#0000FF",cleanNet(i.text),id(),ANCHOR[i.schPaint?.align] || "start",...pt(loc(i)),...sheetFont(i.schPaint,i.size || 2.45),0);
      if(i.kind==="busentry") {
        const v=Waffle.rotate([i.size || 2.54,-(i.size || 2.54)],i.angle || 0);
        return row("BE",0,...pt(loc(i)),...pt([i.x+v[0],i.y+v[1]]),id(),0);
      }
      if(i.kind==="label" || i.kind==="text")return sheetText("L",loc(i),(i.angle || 0)+(i.schPaint?.angle || 0),i.text,i.size,true,i.schPaint);
      if(i.kind==="graphic" && i.points?.length>1)return poly(i.points,i.closed,i.fill,i.width,!!i.dash);
      if(["power","offsheet","offsheetconnector","port"].includes(i.kind)) {
        const isPower=i.kind==="power", gnd=/gnd|earth/.test(i.style || ""), kind=isPower?(gnd?"part_netLabel_gnD":"part_netLabel_vcc"):"part_netLabel_netPort";
        const angle=isPower?((gnd?3:1)-(i.direction ?? (gnd?3:1)))*90:i.angle || 0;
        const hot=pt(loc(i)),base=Waffle.world([0,-2.54],{...i,angle});
        return [row("F",kind,...hot,angle,id(),0),row(...hot),row(cleanNet(i.text),"#000080",...pt(base),0,"start",i.showName===false?0:1,"Arial","7pt","flag",id()),
          poly([loc(i),base],false,false,.254)].join("^^");
      }
      return null;
    }
    function boardText(role,at,v,angle,l,{size,width,...style}={},visible=true) {
      return row("TEXT",role,...pt(at),n(width || Math.max(.1,(size || 1)*.14)),angle || 0,+Waffle.pcbMirror.lettering(style,[2,4,6,8].includes(l)?"Bottom":"Top"),l,"",n(size || 1),clean(v),"",visible?"":"none",id(),"",0);
    }
    function pad(p,at,angle,l,net) {
      const r=p.drill || 0;
      if(p.holeOnly===true && r>0){
        if(!(p.slotLength>r))return row("HOLE",...pt(at),n(r/2),id(),0);
        const ang=(angle || 0)+(p.slotAngle || 0), half=(p.slotLength-r)/2, v=Waffle.rotate([half,0],ang);
        const slot=points([[at[0]-v[0],at[1]-v[1]],[at[0]+v[0],at[1]+v[1]]]);
        return row("PAD","OVAL",...pt(at),n(p.slotLength),n(r),l,"",clean(p.number),n(r/2),"",c.round(-ang),id(),n(p.slotLength),slot,"N",0,Number.isFinite(p.pasteExpansion)?n(p.pasteExpansion):"",Number.isFinite(p.maskExpansion)?n(p.maskExpansion):"");
      }
      const polyPad=p.poly?.length>=3, shape=polyPad?"POLYGON":({rect:"RECT",round:"ELLIPSE",oval:"OVAL",roundrect:"RECT"})[p.shape] || "RECT";
      const sourceAngle=polyPad?angle:-angle;
      const pts=polyPad ? points(p.poly.map(v=>{const q=Waffle.rotate(v,sourceAngle);return [at[0]+q[0],at[1]+q[1]];})) : "";
      if(p.shape==="roundrect" || !polyPad && !["rect","round","oval"].includes(p.shape))add("Pad shape","approximated","Basic pad dimensions retained without a corner-radius control.");
      const half=Math.max(0,((p.slotLength || 0)-r)/2),v=Waffle.rotate([half,0],angle+(p.slotAngle || 0));
      const slot=half?points([[at[0]-v[0],at[1]-v[1]],[at[0]+v[0],at[1]+v[1]]]):"";
      return row("PAD",shape,...pt(at),n(p.w),n(p.h),l,cleanNet(net),clean(p.number),n(r/2),pts,c.round(sourceAngle),id(),half?n(p.slotLength):0,slot,p.plated===false?"N":"Y",0,Number.isFinite(p.pasteExpansion)?n(p.pasteExpansion):"",Number.isFinite(p.maskExpansion)?n(p.maskExpansion):"");
    }
    function boardGraphic(i,abs,inside) {
      if(i.keepout || i.layer==="Keepout"){
        if(!((i.closed || i.fill) && i.points?.length>=3))return null;
        let ps=i.points.map(abs);
        if(Waffle.same(ps[0],ps.at(-1)))ps=ps.slice(0,-1);
        if(ps.length<3)return null;
        // A Top or Bottom keepout keeps its copper layer; an all-layer keepout goes on Multi-Layer.
        return row("SOLIDREGION",layer(i.layer) || layer("Multi"),"",path(ps)+" Z","cutout",id(),"",0);
      }
      const l=layer(i.layer || (i.style==="package"?"Mechanical 13":"Silk"));if(!l)return null;
      if(i.kind==="circle")return row("CIRCLE",...pt(abs(loc(i))),n(i.r),n(i.width || .15),l,id(),0);
      if(i.kind==="label" || i.kind==="text")return boardText("L",abs(loc(i)),i.text,(i.angle||0)+(inside?.angle||0),l,i);
      if(!i.points?.length)return null;
      if(!i.closed && !i.fill){
        const arc=Waffle.pathArc(i), sweep=arc && Waffle.arcSweep(arc);
        if(arc && Math.abs(sweep)<359.999){
          const a=pt(abs(i.points[0])), b=pt(abs(i.points.at(-1))), r=n(arc.r), large=Math.abs(sweep)>180?1:0, sf=sweep>0?0:1;
          return row("ARC",n(i.width || .15),l,cleanNet(i.net),"M "+a[0]+" "+a[1]+" A "+r+" "+r+" 0 "+large+" "+sf+" "+b[0]+" "+b[1],"",id(),0);
        }
      }
      let ps=i.points.map(abs);
      if(i.closed && !Waffle.same(ps[0],ps.at(-1)))ps=[...ps,ps[0]];
      if(i.fill)return row("SOLIDREGION",l,cleanNet(i.net),c.regionRings(i).map(ring=>path(ring.map(abs))+" Z").join(" "),"solid",id(),"",0);
      return row("TRACK",n(i.width || .15),l,cleanNet(i.net),points(ps),id(),0);
    }
    const extraBoardItems=[];
    function footprint(i,def) {
      const chosen=Waffle.placedFootprint(c.defs,i,d);if(!chosen)return null;
      // Everything here is where it stands on the board. The rotation alone counts from the footprint as drawn, which
      // on the bottom is turned over left to right.
      const stands=Waffle.pcbMirror.framed(i,chosen,def,c.defs,i.layer==="Bottom");
      // Standard footprints have no mirror flag: a mirrored part writes its reflected footprint.
      const {item:frame,footprint:fp}=Waffle.pcbMirror.placed(i,chosen);
      const textItem=stands.item, abs=p=>Waffle.world(p,textItem), local=p=>Waffle.world(p,frame), angle=i.angle || 0, silk=layer(i.layer==="Bottom"?"Bottom silk":"Silk");
      if(i.excludeFromBOM)add("Part left out of the BOM","dropped","EasyEDA Standard has this setting on a sheet only.");
      const sub=[row("LIB",...pt(loc(i)),attributes({package:fp.name || def.name,pre:(def.prefix || "U")+"?",value:i.value ?? def.value ?? ""},{...def.parameters,...i.parameters}),-(stands.item.angle || 0),"",id(),i.layer==="Bottom"?2:1,"",0),
        ...[["P","ref",textItem.refAt || [-2,-2],i.ref],["N","value",textItem.valueAt || [-2,2],i.value ?? def.value ?? ""]].map(([role,field,at,text])=>{
          const {row:style,shown}=c.boardLabel(textItem,field);
          return boardText(role,abs(style?.at || at),text,(textItem.angle || 0)+(style?.angle || 0),layer(style?.layer) || silk,style,shown);
        })];
      for(const p of fp.pads || []) {
        if(p.kind==="via"){
          const at=local(loc(p)), diam=p.diameter ?? Math.max(p.w || 0,p.h || 0), drill=p.drill || .3;
          extraBoardItems.push(row("VIA",...pt(at),n(diam || .6),cleanNet((p.number && i.pinNets?.[p.number]) || p.net),n(drill/2),id(),0));
          continue;
        }
        const l=layer(p.drill?"Multi":p.layer || i.layer || "Top");
        if(l){sub.push(pad(p,local(loc(p)),(p.angle || 0)+angle,l,i.pinNets?.[p.number] || p.net));add("Footprint pad","kept");}
        else add("Footprint pad","dropped","Unmapped pad layer.");
      }
      for(const sh of fp.shapes || []) {
        const val=boardGraphic(sh,local,frame), approx=val && (sh.keepout || sh.layer==="Keepout");
        if(val)sub.push(val);
        add("Footprint artwork",!val?"dropped":approx?"approximated":"kept",!val?"Unsupported artwork or layer.":approx?"Keepout exported as an EasyEDA cutout region.":undefined);
      }
      return sub.join("#@$");
    }
    function boardItem(i,def) {
      if(i.sourcePour!=null)return null;
      if(i.kind==="part")return footprint(i,def);
      if(i.kind==="via")return row("VIA",...pt(loc(i)),n(i.diameter),cleanNet(i.net),n(i.drill/2),id(),0);
      if(i.kind==="pad"){const l=layer(i.drill?"Multi":i.layer || "Top");return l?pad(i,loc(i),i.angle || 0,l,i.net):null;}
      // A pour cutout and a keepout are both a region without copper on their layer.
      if(i.kind==="polygon" && i.cutout)return layer(i.layer)?boardGraphic({...i,closed:true,keepout:true},p=>p,null):null;
      if(i.kind==="polygon") {const l=layer(i.layer);return l && i.points?.length>=3 ? row("COPPERAREA",1,l,cleanNet(i.net),path(i.points)+" Z",n(i.clearance || 0),"solid",id(),i.connectStyle==="direct"?"direct":"spoke",i.removeDeadCopper===false?"yes":"none","",0,clean(i.name),i.pourIndex || 0,1,1,0,"yes"):null;}
      if(i.kind==="keepout")return boardGraphic({...i,closed:true,keepout:true},p=>p,null);
      if(["track","graphic","circle","label","text"].includes(i.kind))return boardGraphic(i,p=>p,null);
      return null;
    }
    // EasyEDA has no compile mask: what one covers is written as WaffleSchObjects.maskedExport plans it.
    const masks=pcb?null:maskPlan.of(d);
    for(const item of d.items) {
      c.check(); owner=item;
      const masked=masks?.plan(item);
      if(masked){
        if(masked.as==="pinless")out.push(sheetItem(item,masks.partDef(item,c.defs.get(item.def))));
        else for(const g of masked.items || [])out.push(sheetItem(g,null));
        const offBoard=masked.as==="pinless" && masks.offBoard(item)?" It stays on the BOM and board: this writer has no way to leave it out.":"";
        add(item.kind,masked.as==="dropped"?"dropped":"approximated",masked.reason+offBoard);
        continue;
      }
      const raw=source?.record(item);
      if (raw) {
        kept.add(out.push(raw)-1);add(item.kind,"kept","Verified unchanged native object. Original EasyEDA primitive retained.");
        if(item.layer)layer(item.layer);
      } else {
        const value=pcb?boardItem(item,c.defs.get(item.def)):sheetItem(item,c.defs.get(item.def));
        if(!value){add(item.kind,"dropped","No corresponding editable Standard primitive for this geometry or layer.");continue;}
        out.push(item.locked?withLock(value,tables().locks[pcb?"board":"sheet"]):value);
        const approx=["polygon","keepout","port"].includes(item.kind) || item.keepout || item.layer==="Keepout" || item.arc;
        add(item.kind,approx?"approximated":"kept",approx?"Boundary or connection retained with the available Standard representation.":undefined);
        if(!pcb && item.kind==="wire" && item.net && item.points?.length) {
          const at=item.points[0];
          out.push(sheetItem({kind:"netlabel",x:at[0],y:at[1],text:item.net},null));add("Wire net name","kept","Named using an attached editable net label.");
        }
      }
    }
    owner=null;
    if(pcb){
      if(extraBoardItems.length)out.push(...extraBoardItems);
      if(globalThis.WaffleStackup?.copperLayers)for(const cu of WaffleStackup.copperLayers(d,c.defs))layer(cu);
      const shape=globalThis.WaffleBoardShape?.current(d), loops=shape ? WaffleBoardShape.profileContours(shape) : [], curved=loops.some(loop=>loop.some(s=>s.kind==="arc"));
      for(const ps of shape ? loops.map(loop=>WaffleBoardShape.flattenContour(loop)) : [d.outline || []])if(ps.length>=3){
        out.push(row("TRACK",1,layer("Outline"),"",points([...ps,ps[0]]),id(),0));
        add("Board outline",curved?"approximated":"kept",curved?"Curved outline exported as a closed polyline.":undefined);
      }
    }
    const taken=new Set([...kept].flatMap(k=>[...String(out[k]).matchAll(/(?:^|[~^])(gge[\w-]+)/g)].map(m=>m[1]))), named=[];
    for(let k=1,n=0;k<=seq;k++){let v;do v="gge"+(++n);while(taken.has(v));named[k]=v;}
    for(let k=0;k<out.length;k++)if(!kept.has(k) && typeof out[k]==="string")out[k]=out[k].replace(/\u0001(\d+)\u0002/g,(_,j)=>named[j]);
    const data={head:{...old?.head,docType:pcb?"3":"1",editorVersion:old?.head?.editorVersion || "6.5.22",newgId:true},canvas,shape:out,title:d.name};
    if(pcb){
      for(const note of spare.notes("EasyEDA's Mechanical"))c.add("Mechanical layer","approximated",d,null,note);
      const oldLayers=new Map((old?.layers || []).map(v=>[Number(String(v).split("~")[0]),v]));
      for(const l of [1,2,3,4,10,11])usedLayers.add(l);
      // An inner copper layer's own name, and that of the outer two.
      const named=l=>clean(tables().ownName(d.stackup?.layers?.find(s=>s.key && tables().standardLayer(s.key)===l)?.name));
      const layerRow=l=>{const prev=oldLayers.get(l);return prev && (l<21 || l>52 || String(prev).split("~")[5]!=="false") ? prev : row(l,named(l) || layerNames[l] || "Inner"+(l-20),colors[l] || "#BBBBBB","true","true","true","");};
      data.layers=[...usedLayers].sort((a,b)=>a-b).map(layerRow);
      const set=c.rules(d);
      if(set) {
        const rule={},fields={clearance:{gap:"clearance"},width:{min:"trackWidth"},viaStyle:{holeMin:"viaHoleD",diameterMin:"viaHoleDiameter"}};
        const given=r=>Object.entries(fields[r.type] || {}).filter(([k])=>Number.isFinite(r[k]));
        const allScope=r=>WaffleRules.kit.allScope(r.scope) && WaffleRules.kit.allScope(r.scope2);
        const winners=new Map(), base=new Map((globalThis.WaffleRules?.migrate(null).list || []).filter(r=>fields[r.type]).map(r=>[r.type,r]));
        for(const r of set.all || set.list || []){
          if(given(r).length && r.enabled && allScope(r) && !winners.has(r.type))winners.set(r.type,r);
        }
        for(const r of set.list || []){
          if(winners.get(r.type)!==r){
            c.add("Board rule "+r.type,"dropped",d,r,"This rule, priority or scope cannot be expressed by a Standard default dimension.");continue;
          }
          for(const [k,to] of given(r))rule[to]=n(r[k]);
          const template=base.get(r.type);
          const sourceIdentity=c.defaultRuleKeys?.get(r.id) ?? r.id;
          const exact=template && template.id===sourceIdentity && Object.keys(r).every(k=>
            k==="id" || k==="origin" || k in fields[r.type] || k==="scope" || k==="scope2" || r[k]===template[k]);
          c.add("Board rule "+r.type,exact?"kept":"approximated",d,r,exact?undefined:"The all-object minimum is written; the additional native rule settings or identity are omitted.");
        }
        // Version-one standalone board data can be read without the rule-book module.
        if(!set.list)for(const [from,to] of [["clearance","clearance"],["trackWidth","trackWidth"],["viaDrill","viaHoleD"]])if(Number.isFinite(set.defaults?.[from]))rule[to]=n(set.defaults[from]);
        if(Object.keys(rule).length)data.DRCRULE={Default:rule};
        if(Object.keys(set.nets || {}).length)add("Net-specific board rules","dropped","Only defaults are supported.",Object.keys(set.nets).length);
      }
    }
    c.add(pcb?"PCB document":"Schematic document","kept",d);
    return {name:c.stems.get(d.id)+".json",text:JSON.stringify(data,null,2)+"\n"};
  }
  return Object.freeze({write:c=>{const allDocs=[...c.docs,...c.project.documents.filter(d=>!c.docs.some(x=>x.id===d.id))], maskPlan=WaffleSchObjects.maskedExport(allDocs,c.defs), netMap=netSanitizer(c.docs,c.defs);return c.docs.map(d=>documentFile(c,d,maskPlan,netMap));}});
})();
