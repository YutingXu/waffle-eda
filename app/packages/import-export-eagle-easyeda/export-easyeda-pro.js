"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
globalThis.WaffleEasyEDAProWriter = (() => {
  // Layer numbers and units (10 mil on the sheet, 1 mil on the board) are the importer's (import-easyeda.js).
  const tables=()=>WaffleEasyEDAImport.tables;
  const titles={1:"TOP",2:"BOTTOM",3:"TOP_SILK",4:"BOTTOM_SILK",5:"TOP_SOLDER_MASK",6:"BOTTOM_SOLDER_MASK",7:"TOP_PASTE_MASK",8:"BOTTOM_PASTE_MASK",9:"TOP_ASSEMBLY",10:"BOTTOM_ASSEMBLY",11:"OUTLINE",12:"MULTI",13:"DOCUMENT"};
  // EasyEDA Pro's custom layers, which take the mechanical layers it has none for.
  const CUSTOM=Array.from({length:30},(_,i)=>71+i);
  const palette={1:"#ff0000",2:"#0000ff",3:"#ffcc00",4:"#33cc66",11:"#cc00cc"};
  const types={0:1,1:3,2:2,4:0,7:4}, loc=i=>[i.x,i.y];
  // The text columns of a STRING and of a board ATTR: font, size, stroke, bold, italic, anchor, angle, reverse, its margin and mirror.
  const ANCHORS=["top-left","middle-left","bottom-left","top-center","center","bottom-center","top-right","middle-right","bottom-right"];
  const letters=(c,t,layer,angle,size,width)=>["default",c.round((t?.size || size)/tables().MIL),c.round((t?.width || width)/tables().MIL),0,+!!t?.italic,ANCHORS.indexOf(t?.justify)+1 || 3,c.round(angle),+!!t?.inverted,t?.inverted?c.round((t.margin || 0)/tables().MIL):0,+Waffle.pcbMirror.lettering(t || {},[2,4,6,8,10].includes(layer)?"Bottom":"Top")];
  const encode=rows=>rows.map(r=>JSON.stringify(r)).join("\n")+"\n";
  const uuid=key=>WaffleSourceFile.sha256(WaffleZip.utf8(key)).slice(0,32);
  // Library files are named by what they hold, so a reopened, unchanged project saves to the same bytes:
  // pins and pads by their geometry, without their record IDs (model.js terminalGeometry).
  const content=v=>JSON.stringify(v,(k,x)=>k==="id"?undefined:x);
  const terminals=(owner,key)=>owner && {...owner,[key]:owner[key]?.map(Waffle.terminalGeometry)};
  const font=["FONTSTYLE","st2",null,null,null,7,null,null,null,null,2,0];
  const lineStyle=["LINESTYLE","st1",null,0,"",1];
  // Line type 1 is dashed (ESCH_PrimitiveLineType).
  const dashStyle=["LINESTYLE","st3",null,1,"",1];
  const attr=(id,parent,name,value,p=null,show=false,angle=0,style="st2")=>["ATTR",id,parent,name,String(value ?? ""),0,+show,p?.[0]??null,p?.[1]??null,angle,style,0];
  // Pin text: names run from the body end inwards, numbers sit centred on the pin line.
  const pinFonts=[["name-left",1,0],["name-right",1,2],["number",2,1]].map(([k,v,h])=>["FONTSTYLE",k,null,null,null,7,null,null,null,null,v,h]);
  function packageFiles(c,docs,stem) {
    const files=[], meta={schematics:{},pcbs:{},panels:{},symbols:{},footprints:{},devices:{},boards:{},config:{title:stem,cbbProject:false}};
    const fpIds=new Map(),symbolIds=new Map(),schematicParents=new Map(),pcbKeys=[],owners=new Map(),sheetIds=new Set();
    // A Pro Device and Unique ID bind a schematic placement to its board
    // footprint. A repeated R1 on a different source board has its own identity.
    const projects=new Map(), links=new Map();
    // A part read from EasyEDA Pro keeps its Unique ID while no other placement in the package claims it.
    const claimed=new Map();
    const uniqueId=(i,fallback,v=i.parameters?.["Unique ID"])=>{
      if(typeof v!=="string" || !v || claimed.has(v) && claimed.get(v)!==i.id)return fallback;
      claimed.set(v,i.id);return v;
    };
    // A Pro board keeps each component's Unique ID on its COMPONENT row; the Designator ATTR names it.
    const sourceRows=d=>(c.source(d)?.lines || []).flatMap(line=>{try{const r=JSON.parse(line);return Array.isArray(r)?[r]:[];}catch{return []; /* silent: probe (a line that is no JSON row holds no Unique ID and no layer) */}});
    function heldIds(d) {
      const rows=sourceRows(d);
      const byComponent=new Map(rows.filter(r=>r[0]==="COMPONENT").map(r=>[r[1],r[7]?.["Unique ID"]]));
      return new Map(rows.filter(r=>r[0]==="ATTR" && r[7]==="Designator" && byComponent.get(r[3])).map(r=>[String(r[8]),byComponent.get(r[3])]));
    }
    // What a compile mask covers on each sheet (WaffleSchObjects.maskedExport). A linked symbol is the
    // masked definition, on the schematic and the board alike; a part with no live unit is not linked.
    const allDocs=[...c.docs,...c.project.documents.filter(d=>!c.docs.some(x=>x.id===d.id))];
    const maskPlan=WaffleSchObjects.maskedExport(allDocs,c.defs);
    for(const d of docs){
      const masks=d.kind==="schematic"?maskPlan.of(d):null;
      const src=c.source(d), projectKey=src?.manifest || c.project;
      if(!projects.has(projectKey))projects.set(projectKey,new Map());
      const manifest=src?.manifest, member=src?.path || "", pcb=/(?:^|\/)PCB\/([^/]+)\.epcb$/i.exec(member);
      const associations=Object.values(manifest?.boards || {}), sheet=/(?:^|\/)SHEET\/([^/]+)\//i.exec(member)?.[1];
      const group=sheet && associations.some(b=>b?.schematic===sheet)?sheet:(pcb && associations.find(b=>b?.pcb===pcb[1])?.schematic) || "";
      const groups=projects.get(projectKey);
      for(const i of d.items)if(i.kind==="part" && i.link){
        const key=JSON.stringify([group,i.link,i.ref]), def=c.defs.get(i.def);
        if(!groups.has(key))groups.set(key,{key:uuid("instance/"+d.id+"/"+i.id)});
        const pair=groups.get(key);links.set(i.id,pair);
        if(!pair.kept && (pair.kept=uniqueId(i,null)))pair.key=pair.kept;
        if(d.kind==="schematic"){
          const sym=masks.partDef(i,def);
          if(pair.sym && pair.sym!==sym)pair.ambiguous=true;
          pair.sym=sym;if(masks.offBoard(i))pair.off=true;
        }
        else{if(pair.pcb)pair.ambiguous=true;pair.pcb=i;pair.fp=def;pair.board=d;}
      }
    }
    let seq=0,owner=null,doc;
    // A new primitive takes a placeholder id. Once the original records kept verbatim are known,
    // placeholders are numbered past their ids only, so a reopened, unchanged project numbers alike.
    const keptIds=new Set();
    const id=()=>"\u0001"+(++seq)+"\u0002";
    const add=(kind,status,why,count)=>c.add(kind,status,doc,owner,why,count);
    const {U,MIL,proLayer}=tables(), boardDocs=docs.filter(d=>d.kind==="pcb"), spare=WaffleImportFormats.spareLayers(CUSTOM,boardDocs), layerRows=new Map();
    // A layer of the designer's own that was read from Pro keeps its number and its row.
    for(const d of boardDocs)if(d.layerNames)for(const r of sourceRows(d))if(r[0]==="LAYER")for(const [key,name] of Object.entries(d.layerNames))
      if(name===String(r[3] || r[2]) && !proLayer(key)){spare.hold(key,+r[1]);if(spare.number(key)===+r[1])layerRows.set(+r[1],r);}
    const layerNumber=name=>proLayer(name) || spare.number(name);
    // Whether an original record is on the layer its object is written on now.
    const sameLayer=(r,i)=>proLayer(i.layer) || !["LINE","ARC","POLY","FILL"].includes(r[0]) || spare.number(i.layer)===+r[4];
    const sp=p=>[c.round(p[0]/U),c.round(-p[1]/U)], bp=p=>[c.round(p[0]/MIL),c.round(-p[1]/MIL)];
    const mil=n=>c.round(n/MIL);
    const pack=(name,rows)=>files.push({name,rows});
    // EasyEDA's own files say of each entry where it came from, and other readers (KiCad) refuse one that does not.
    const origin=source=>({source,version:"1",tags:{parent_tag:[],child_tag:[]},custom_tags:""});
    const header=(type,format,info)=>[["DOCTYPE",type,format],["HEAD",info]];
    function outlinePoints(sh) {
      if(sh.points?.length>=2)return sh.points;
      return null;
    }
    function symbol(def,flag=false) {
      const geo=flag?null:def?.symbol;if(!geo && !flag)return null;
      const name=flag ? "Net flag" : def.name || def.id, key=flag?"easyeda-netflag":def.id;
      if(symbolIds.has(key))return symbolIds.get(key);
      const sid=uuid("symbol/"+(flag?key:content([name,terminals(geo,"pins"),...Waffle.shownPinText(def)]))),kind=flag?18:2;
      symbolIds.set(key,sid);if(meta.symbols[sid])return sid;meta.symbols[sid]={title:name,type:kind,desc:"",...origin(sid)};
      const rows=[...header("SYMBOL","1.1",{symbolType:kind,originX:0,originY:0,version:"2"}),lineStyle,font,...(flag?[]:pinFonts)];
      const total=Math.max(1, Waffle.unitCount(def) || 1);
      for(let unit=1;unit<=total;unit++){
        rows.push(["PART",flag?"":name+"."+unit,{}]);
        if(flag){
          const k=id();
          rows.push(["PIN",k,1,1,0,0,5,90,null,0,0],attr(id(),k,"NUMBER","1"),attr(id(),k,"NAME","NET"),["POLY",id(),[-3,5,3,5],0,"st1",0]);
          continue;
        }
        const part=Waffle.gate(geo,{unit},def);
        const drawing=c.pinDrawing(part,def);
        for(const sh of part.shapes || []){
          if(drawing.lines.has(sh))continue;
          const k=id();let rec;
          if(sh.kind==="path" && sh.points?.length>=2)rec=["POLY",k,sh.points.flatMap(sp),+!!sh.closed,"st1",0];
          else if(sh.kind==="circle")rec=["CIRCLE",k,...sp(loc(sh)),c.round(sh.r/U),"st1",0];
          else if(sh.kind==="text")rec=["TEXT",k,...sp(loc(sh)),-(sh.angle || 0),String(sh.text || ""),"st2",0];
          if(rec)rows.push(rec);add("Symbol artwork",rec?"approximated":"dropped",rec?"Geometry retained using Pro schematic artwork styles.":"Unsupported symbol geometry.");
        }
        for(const pin of part.pins || []){
          const k=id(),xy=sp(loc(pin)),v=types[pin.electrical]??0;
          const {inner,text,out}=drawing.of.get(pin);
          rows.push(["PIN",k,pin.hidden?0:1,v,...xy,inner?c.round(Math.hypot(...out)/U):0,out?c.round(Math.atan2(out[1],-out[0])*180/Math.PI):-(pin.angle || 0),null,0,0]);
          const [dx,dy]=text?.direction || [],turn=dy?90:0;
          rows.push(attr(id(),k,"NUMBER",pin.number,text && sp([(text.start[0]+text.end[0])/2,(text.start[1]+text.end[1])/2]),!!text?.number,turn,text?"number":"st2"),
            attr(id(),k,"NAME",pin.name,text && sp([text.start[0]-dx*.6,text.start[1]-dy*.6]),!!text?.name,turn,!text?"st2":dx>0 || dy<0?"name-right":"name-left"));
          add("Symbol pin",pin.electrical!=null && types[pin.electrical]==null?"approximated":"kept",pin.electrical!=null && types[pin.electrical]==null?"Electrical type mapped to unspecified.":undefined);
        }
      }
      pack("SYMBOL/"+sid+".esym",rows);return sid;
    }
    function boardPad(p,point,angle,l,net) {
      const w=mil(p.w),h=mil(p.h),drill=p.drill?mil(p.drill):0;
      const mask=Number.isFinite(p.maskExpansion)?mil(p.maskExpansion):null,paste=Number.isFinite(p.pasteExpansion)?mil(p.pasteExpansion):null;
      if(p.holeOnly===true && drill>0){
        const isSlot=p.slotLength>p.drill, slotLen=isSlot?mil(p.slotLength):drill, ang=isSlot?(angle || 0)+(p.slotAngle || 0):angle || 0;
        return ["PAD",id(),0,"",l,String(p.number ?? ""),...bp(point),c.round(-ang),[isSlot?"SLOT":"ROUND",slotLen,drill],[isSlot?"OVAL":"ROUND",slotLen,drill],[],0,0,0,0,0,mask,mask,paste,paste,0,null,null,null,null,[]];
      }
      const custom=Array.isArray(p.poly) && p.poly.length>=3;
      let shape;
      if(custom){
        const abs=p.poly.map(v=>{const q=Waffle.rotate(v,angle || 0);return bp([point[0]+q[0],point[1]+q[1]]);});
        if(!Waffle.same(abs[0],abs.at(-1)))abs.push(abs[0]);
        shape=["POLYGON",[...abs[0],"L",...abs.slice(1).flat()]];
      }else shape=p.shape==="round" || p.shape==="oval" ? ["ROUND",w,h] :
        ["RECT",w,h,p.shape==="roundrect"?c.round(Math.min(w,h)*Waffle.padCornerRatio(p)):0];
      if(!custom && !["round","oval","rect","roundrect"].includes(p.shape))add("Pad outline","approximated","Exported using the pad width and height.");
      const isSlot=drill>0 && p.slotLength>p.drill;
      return ["PAD",id(),0,String(net || ""),l,String(p.number ?? ""),...bp(point),c.round(-angle),drill?[isSlot?"SLOT":"ROUND",isSlot?mil(p.slotLength):drill,drill]:null,shape,[],0,0,-(p.slotAngle || 0),p.plated===false?0:1,0,mask,mask,paste,paste,0,null,null,null,null,[]];
    }
    function drawing(rows,sh,point,layer,angle=0) {
      if(sh.keepout || sh.layer==="Keepout"){
        if(!((sh.closed || sh.fill) && sh.points?.length>=3))return false;
        const p=sh.points.map(v=>bp(point(v)));
        if(!Waffle.same(p[0],p.at(-1)))p.push(p[0]);
        const targetLayer=sh.layer==="Keepout" || !sh.layer?12:layer || 12;
        rows.push(["REGION",id(),0,targetLayer,.2,[2,7],[[...p[0],"L",...p.slice(1).flat()]],0,null]);
        return true;
      }
      if(!layer)return false;
      if(sh.kind==="text" || sh.kind==="label"){
        rows.push(["STRING",id(),0,layer,...bp(point(loc(sh))),String(sh.text || ""),...letters(c,sh,layer,-angle-(sh.angle || 0),1,.13),0]);return true;
      }
      if(sh.kind==="circle") {
        const p=bp(point(loc(sh)));rows.push(["POLY",id(),0,"",layer,mil(sh.width || .15),["CIRCLE",...p,mil(sh.r)],0]);return true;
      }
      const ps=outlinePoints(sh);if(!ps)return false;
      if(!sh.closed && !sh.fill){
        const arc=Waffle.pathArc(sh), sweep=arc && Waffle.arcSweep(arc);
        if(arc && Math.abs(sweep)<359.999){
          const o=point([0,0]),u=point([1,0]),v=point([0,1]),flipped=(u[0]-o[0])*(v[1]-o[1])-(u[1]-o[1])*(v[0]-o[0])<0;
          rows.push(["ARC",id(),0,String(sh.net || ""),layer,...bp(point(ps[0])),...bp(point(ps.at(-1))),c.round(flipped?-sweep:sweep),mil(sh.width || .15),0]);
          return true;
        }
      }
      const p=ps.map(v=>bp(point(v)));
      if(sh.closed && !Waffle.same(p[0],p.at(-1)))p.push(p[0]);
      if(sh.fill)rows.push(["FILL",id(),0,String(sh.net || ""),layer,mil(sh.width || 0),0,[[...p[0],"L",...p.slice(1).flat()]],0]);
      // A track is copper segments; a drawn path of more points is one polyline, as the importer reads it.
      else if(sh.kind==="track" || sh.kind==="path" && p.length<3)for(let j=1;j<p.length;j++)rows.push(["LINE",id(),0,String(sh.net || ""),layer,...p[j-1],...p[j],mil(sh.width || .15),0]);
      else rows.push(["POLY",id(),0,String(sh.net || ""),layer,mil(sh.width || .15),[...p[0],"L",...p.slice(1).flat()],0]);
      return true;
    }
    const flipLayer=name=>{const m=Waffle.pcbMirror.layer(name);return m!==name?m:Waffle.pcbMirror.mechanicalTwin({})(name);};
    // item: the placed part on board, whose footprint (its chosen alternate, or the default) is written.
    function footprint(def,bottom=false,mirror=false,item=null,board=null) {
      // Pro board components have no mirror flag: a mirrored part uses its reflected footprint.
      const chosen=item?Waffle.placedFootprint(c.defs,item,board):def?.footprint, alternate=item?.footprintName && chosen && chosen!==def.footprint ? "/"+chosen.name : "";
      // Pro turns a bottom footprint over top to bottom, and the rotation of its component goes with that drawing.
      const fp=Waffle.pcbMirror.placed({mirror},Waffle.pcbMirror.framed({layer:bottom?"Bottom":"Top"},chosen,def,c.defs).footprint).footprint;if(!fp)return null;
      const name=(fp.name || def.name || def.id)+(mirror?" (mirrored)":""), key=def.id+alternate+"/"+bottom+(mirror?"/mirror":"");
      if(fpIds.has(key))return fpIds.get(key);
      const fid=uuid("footprint/"+content([name,terminals(fp,"pads"),bottom])), pads=new Map(), defaultNets=new Map();
      if(meta.footprints[fid]){const same=[...fpIds.values()].find(v=>v.fid===fid);fpIds.set(key,same);return same;}
      const rows=header("FOOTPRINT","1.8",{editorVersion:"2.2",title:name});
      const bottomFramed=bottom && ((fp.pads || []).some(p=>/^Bottom/.test(p.layer || "")) || (fp.shapes || []).some(s=>/^Bottom/.test(s.layer || "")));
      const pt=p=>bottom?[p[0],-p[1]]:p, lay=name=>layerNumber(bottomFramed?flipLayer(name):bottom && /^Bottom/.test(name || "")?flipLayer(name):name);
      for(const p of fp.pads || []){
        if(p.kind==="via")continue;
        const l=lay(p.drill?"Multi":p.layer || "Top");if(!l){add("Footprint pad","dropped","Unmapped physical pad layer.");continue;}
        const native=bottom && (p.poly || p.slotAngle) ? {...p,slotAngle:-(p.slotAngle || 0),...(p.poly?{poly:p.poly.map(pt)}:{})}:p;
        const rec=boardPad(native,pt(loc(p)),bottom?-(p.angle||0):p.angle||0,l,"");rows.push(rec);
        const number=String(p.number??"");if(!pads.has(number))pads.set(number,[]);pads.get(number).push(rec[1]);if(p.net)defaultNets.set(number,p.net);add("Footprint pad","kept");
      }
      for(const sh of fp.shapes || []){
        const isKo=!!(sh.keepout || sh.layer==="Keepout");
        const ok=drawing(rows,sh,pt,lay(sh.layer || (sh.style==="package"?"Mechanical 13":"Silk")));
        add("Footprint artwork",!ok?"dropped":isKo?"approximated":"kept",!ok?"Unsupported footprint artwork or layer.":isKo?"Keepout exported as an EasyEDA Pro REGION.":undefined);
      }
      const value={fid,pads,defaultNets};fpIds.set(key,value);meta.footprints[fid]={title:name,type:4,desc:"",...origin(fid)};pack("FOOTPRINT/"+fid+".efoo",rows);return value;
    }
    function device(def,sid,fp) {
      const did=uuid("device/"+content([def.name,def.value,def.parameters])+"/"+(sid || "")+"/"+(fp?.fid || ""));
      if(!meta.devices[did])meta.devices[did]={title:def.name || def.id,attributes:{...def.parameters,...(sid?{Symbol:sid}:{}),...(fp?{Footprint:fp.fid}:{}),Value:String(def.value || "")},description:"",images:[],...origin(did)};
      return did;
    }
    function placement(i,def,side,mirror=false,board=null,held=null) {
      const p=links.get(i.id), matched=p && !p.off && !p.ambiguous && p.sym?.symbol && p.fp?.footprint;
      const symbolDef=matched?p.sym:def, footprintDef=matched?p.fp:def;
      const sid=symbolDef?.symbol?symbol(symbolDef):null, fp=footprint(footprintDef,matched?p.pcb.layer==="Bottom":side==="Bottom",matched?p.pcb.mirror===true:mirror,matched?p.pcb:i,matched?p.board:board);
      const key=matched?p.key:uniqueId(i,uniqueId(i,uuid("instance/"+i.id),held?.get(i.ref)));
      return {sid,fp,key,did:device(symbolDef,sid,fp),part:(symbolDef.name || symbolDef.id)+"."+(i.unit || i.part || 1)};
    }
    function schematic(d) {
      // EasyEDA has no compile mask: what one covers is written as WaffleSchObjects.maskedExport plans it.
      const masks=maskPlan.of(d), dashed=d.items.some(i=>i.kind==="compilemask");
      const rows=[...header("SCH","1.1",{originX:0,originY:0,version:"2"}),lineStyle,...(dashed?[dashStyle]:[]),font];
      const wires=d.items.filter(i=>i.kind==="wire" || i.kind==="bus"), wireIds=new Map(wires.map(w=>[w.id,id()]));
      const ON_PAD=1e-3, on=(p,a,b)=>Math.abs((b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0]))<=1e-7 && (p[0]-a[0])*(p[0]-b[0])+(p[1]-a[1])*(p[1]-b[1])<=1e-7;
      const wireSegs=[];
      for(const w of wires)for(let n=1;n<w.points.length;n++)wireSegs.push({w,a:w.points[n-1],b:w.points[n]});
      const wireGrid=WaffleSpatial.create(wireSegs,s=>[Math.min(s.a[0],s.b[0]),Math.min(s.a[1],s.b[1]),Math.max(s.a[0],s.b[0]),Math.max(s.a[1],s.b[1])],25.4);
      const at=(p,kind="wire")=>wireGrid.query([p[0]-ON_PAD,p[1]-ON_PAD,p[0]+ON_PAD,p[1]+ON_PAD]).find(s=>s.w.kind===kind && on(p,s.a,s.b))?.w;
      const joints=d.items.filter(i=>i.kind==="junction" && !masks.ids.has(i.id)).map(loc), jointKeys=new Set(joints.map(Waffle.pointKey));
      const jointGrid=WaffleSpatial.create(joints,p=>[p[0],p[1],p[0],p[1]],25.4);
      const labelWires=new Map(),named=new Map(), circuit=Waffle.connectivity(d,c.defs), pinKeys=new Set();
      for(const i of d.items)if(i.kind==="part" && !masks.ids.has(i.id)){
        const def=masks.partDef(i,c.defs.get(i.def));
        if(def?.symbol)for(const p of Waffle.pins(i,def,"schematic"))pinKeys.add(Waffle.pointKey(p.at));
      }
      for(const i of d.items)if(i.kind==="netlabel" && !masks.ids.has(i.id)){
        const w=at(loc(i)) || at(loc(i),"bus");if(!w)continue;
        labelWires.set(i.id,w);if(!named.has(w.id))named.set(w.id,new Set());named.get(w.id).add(i.text);
      }
      for(const i of d.items){
        c.check();owner=i;let ok=true,why;
        const masked=masks.plan(i);
        if(masked && masked.as!=="pinless"){
          for(const g of masked.items || [])rows.push(g.kind==="label"?["TEXT",id(),...sp(loc(g)),0,g.text,"st2",0]:["POLY",id(),g.points.flatMap(sp),+!!g.closed,g.dash?"st3":"st1",0]);
          add(i.kind,masked.as==="dropped"?"dropped":"approximated",masked.reason);
          continue;
        }
        if(i.kind==="wire" || i.kind==="bus"){
          const k=wireIds.get(i.id), segs=[];
          let current=[];
          for(let j=1;j<i.points.length;j++) {
            const a=i.points[j-1],b=i.points[j],inner=jointGrid.query([Math.min(a[0],b[0])-ON_PAD,Math.min(a[1],b[1])-ON_PAD,Math.max(a[0],b[0])+ON_PAD,Math.max(a[1],b[1])+ON_PAD]).filter(p=>!Waffle.same(p,a)&&!Waffle.same(p,b)&&on(p,a,b)).sort((x,y)=>Math.hypot(x[0]-a[0],x[1]-a[1])-Math.hypot(y[0]-a[0],y[1]-a[1]));
            if(!current.length)current.push(...sp(a));
            for(const p of inner){current.push(...sp(p));segs.push(current);current=sp(p);}
            current.push(...sp(b));
            if(j<i.points.length-1 && jointKeys.has(Waffle.pointKey(b))){segs.push(current);current=sp(b);}
          }
          if(current.length>=4)segs.push(current);
          if(!segs.length)ok=false;else rows.push([i.kind==="wire"?"WIRE":"BUS",k,segs,"st1",0]);
          const net=i.net || circuit.byWire.get(i.id) || "";
          if(ok && !named.get(i.id)?.size)rows.push(attr(id(),k,"NET",net));
        } else if(i.kind==="junction"){
          ok=!!at(loc(i));why=ok?"Expressed through connected wire vertices.":undefined;
        } else if(i.kind==="netlabel"){
          const w=labelWires.get(i.id);
          if(w)rows.push(attr(id(),wireIds.get(w.id),"NET",i.text,sp(loc(i)),true));
          else if(pinKeys.has(Waffle.pointKey(loc(i)))){
            const wk=id(), xy=sp(loc(i));
            rows.push(["WIRE",wk,[[...xy,...xy]],"st1",0],attr(id(),wk,"NET",i.text,xy,true,-(i.angle || 0)));
          } else {rows.push(["TEXT",id(),...sp(loc(i)),-(i.angle || 0),String(i.text),"st2",0]);why="Unattached net label preserved as visible text.";}
        } else if(i.kind==="label" || i.kind==="text")rows.push(["TEXT",id(),...sp(loc(i)),-(i.angle || 0),String(i.text || ""),"st2",0]);
        else if(i.kind==="graphic" && i.points?.length>=2)rows.push(["POLY",id(),i.points.flatMap(sp),+!!i.closed,"st1",0]);
        else if(i.kind==="part"){
          const def=masks.partDef(i,c.defs.get(i.def));if(!def?.symbol)ok=false;
          else {
            const placed=placement(i,def),k=id(),xy=sp(loc(i));
            why=masked && masked.reason+(masks.offBoard(i)?" It is not linked to the board, and stays on the BOM: this writer has no way to leave it out.":"");
            const angle=i.mirror?(i.angle || 0):-(i.angle || 0);
            rows.push(["COMPONENT",k,placed.part,...xy,angle,+!!i.mirror,{},0],attr(id(),k,"Device",placed.did),attr(id(),k,"Symbol",placed.sid),attr(id(),k,"Unique ID",placed.key),
              attr(id(),k,"Designator",i.ref,sp(Waffle.world(i.refAt || [-2.54,-2.54],i)),i.showRef!==false),attr(id(),k,"Value",i.value ?? def.value ?? "",sp(Waffle.world(i.valueAt || [-2.54,2.54],i)),i.showValue!==false));
            for(const [key,v] of Object.entries(i.parameters || {}))if(!["Unique ID","Device","Symbol","Designator","Value"].includes(key))rows.push(attr(id(),k,key,v));
          }
        }else if(["power","port","offsheet","offsheetconnector"].includes(i.kind)){
          const sid=symbol(null,true),k=id(),xy=sp(loc(i));rows.push(["COMPONENT",k,"",...xy,-(i.angle || 0),0,{},0],attr(id(),k,"Symbol",sid),attr(id(),k,"Global Net Name",i.text,xy,true));
          why="Named connection exported as a Pro net flag; native port appearance and direction differ.";
        } else ok=false;
        add(i.kind,ok?(why?"approximated":"kept"):"dropped",why || (ok?undefined:"No equivalent editable Pro schematic primitive was emitted."));
      }
      const source=c.source(d),legacy=/(?:^|\/)SHEET\/([^/]+)\/(\d+)\.esch$/i.exec(source?.path || "");
      // A sheet read from Pro keeps its schematic and sheet identities, unless another source already uses them.
      const kept=legacy && (owners.get(legacy[1]) ?? source.manifest)===source.manifest;
      const identity=kept?legacy[1]:uuid("schematic/"+(legacy?legacy[1]:c.project.id || c.project.name));
      if(kept)owners.set(identity,source.manifest);
      let group=meta.schematics[identity];if(!group)group=meta.schematics[identity]={name:legacy && source.manifest?.schematics?.[legacy[1]]?.name || d.name,sheets:[]};
      if(legacy)schematicParents.set(source.manifest, new Map([...(schematicParents.get(source.manifest) || []),[legacy[1],identity]]));
      const sheet=group.sheets.length+1, read=kept && source.manifest?.schematics?.[identity]?.sheets?.find(x=>String(x?.id)===legacy[2])?.uuid;
      group.sheets.push({id:sheet,name:d.name,uuid:typeof read==="string" && !sheetIds.has(read)?read:uuid("sheet/"+d.id)});sheetIds.add(group.sheets.at(-1).uuid);
      pack("SHEET/"+identity+"/"+sheet+".esch",rows);
    }
    function pcb(d) {
      const out=[],nets=new Set(), usedLayers=new Set([1,2,3,4,11,12]), held=heldIds(d);
      const layer=name=>{const l=layerNumber(name);if(l)usedLayers.add(l);return l;};
      if(globalThis.WaffleStackup?.copperLayers)for(const cu of WaffleStackup.copperLayers(d,c.defs))layer(cu);
      const pcbAttr=(parent,key,val,l=3,x=null,y=null,show=false,text=null,angle=0)=>["ATTR",id(),0,parent,l,x,y,key,String(val??""),0,+show,...letters(c,text,l,angle,1.143,.1524),0];
      const partText=(k,i,field,key,val,silk,at,show)=>{const t=c.boardLabel(i,field);return pcbAttr(k,key,val,layer(t?.layer) || silk,...bp(Waffle.world(t?.at || at,i)),show!==false,t,t?-t.angle-(i.angle || 0):0);};
      for(const i of d.items){
        c.check();owner=i;let ok=true,why;
        if(i.sourcePour!=null)continue;
        if(i.kind==="keepout" || i.keepout===true || i.layer==="Keepout" || i.kind==="polygon" && i.cutout){
          const closed=i.kind==="keepout" || i.cutout || i.closed || i.fill;
          if(closed && i.points?.length>=3){
            const ps=i.points.map(bp);if(!Waffle.same(ps[0],ps.at(-1)))ps.push(ps[0]);
            const rl=i.layer && i.layer!=="Keepout"?layer(i.layer) || 12:12;
            out.push(["REGION",id(),0,rl,.2,[2,7],[[...ps[0],"L",...ps.slice(1).flat()]],0,null]);
            add(i.kind,"approximated","Keepout or pour cutout exported as an EasyEDA Pro REGION.");
          } else add(i.kind,"dropped","Open keepout geometry cannot be exported as an EasyEDA Pro REGION.");
          continue;
        }
        const net=String(i.net || "");if(net)nets.add(net);
        const raw=c.source(d)?.record(i);
        if(raw){const r=JSON.parse(raw);if(!r[2] && sameLayer(r,i) && (r[0]!=="VIA" || !r[4]) && ["LINE","ARC","PAD","VIA","POLY","FILL","POUR","REGION"].includes(r[0])){out.push(r);keptIds.add(String(r[1]));if(i.layer)layer(i.layer);add(i.kind,"kept","Verified unchanged original Pro record retained.");continue;}}
        const l=layer(i.layer || "Top");
        if(i.kind==="part"){
          const def=c.defs.get(i.def), chosenFp=Waffle.placedFootprint(c.defs,i,d);if(!chosenFp)ok=false;
          else{
            const placed=placement(i,def,i.layer,i.mirror===true,d,held),fp=placed.fp,k=id(),silk=i.layer==="Bottom"?4:3;
            out.push(["COMPONENT",k,0,l,...bp(loc(i)),Waffle.pcbMirror.rotation(i,c.defs),{"Unique ID":placed.key},0,null],pcbAttr(k,"Device",placed.did),pcbAttr(k,"Footprint",fp.fid),
              partText(k,i,"ref","Designator",i.ref,silk,i.refAt || [-2,-2],i.showRef),partText(k,i,"value","Value",i.value ?? def.value ?? "",silk,i.valueAt || [-2,2],i.showValue));
            for(const [number,pids] of fp.pads){const value=i.pinNets?.[number] || fp.defaultNets.get(number);if(value){nets.add(value);for(const pid of pids)out.push(["PAD_NET",k,number,String(value),pid]);}}
            if(chosenFp.pads?.some(p=>p.kind==="via")){
              const {item:frame,footprint:pfp}=Waffle.pcbMirror.placed(i,chosenFp);
              for(const p of pfp.pads || [])if(p.kind==="via"){
                const at=Waffle.world([p.x,p.y],frame), vnet=String((p.number && i.pinNets?.[p.number]) || p.net || "");
                if(vnet)nets.add(vnet);
                const diam=p.diameter ?? Math.max(p.w || 0,p.h || 0);
                out.push(["VIA",id(),0,vnet,"",...bp(at),mil(p.drill || .3),mil(diam || .6),0,Number.isFinite(p.maskExpansion)?mil(p.maskExpansion):null,Number.isFinite(p.maskExpansion)?mil(p.maskExpansion):null,0,[]]);
              }
            }
          }
        }else if(i.kind==="via")out.push(["VIA",id(),0,net,"",...bp(loc(i)),mil(i.drill),mil(i.diameter),0,Number.isFinite(i.maskExpansion)?mil(i.maskExpansion):null,Number.isFinite(i.maskExpansion)?mil(i.maskExpansion):null,0,[]]);
        else if(i.kind==="pad" && l)out.push(boardPad(i,loc(i),i.angle || 0,l,net));
        else if(i.kind==="polygon" && l && i.points?.length>=3){
          const ps=i.points.map(bp);
          out.push(["POUR",id(),0,net,l,.2,String(i.name || ""),i.pourIndex || 0,[[...ps[0],"L",...ps.slice(1).flat()]],["SOLID",0],0,0]);
          why="Pour outline, layer and net retained; fill must be regenerated under the target rules.";
        }else if(["track","graphic","label","text","circle"].includes(i.kind)) {ok=drawing(out,i,p=>p,l);if(ok && i.arc && out.at(-1)?.[0]!=="ARC")why="Curved artwork emitted from its editable point projection.";}
        else ok=false;
        add(i.kind,ok?(why?"approximated":"kept"):"dropped",why || (ok?undefined:"No corresponding Pro board primitive or physical layer."));
      }
      owner=null;
      const shape=globalThis.WaffleBoardShape?.current(d);
      if(shape)for(const loop of WaffleBoardShape.profileContours(shape)){
        const ps=WaffleBoardShape.flattenContour(loop).map(bp);if(ps.length<3)continue;
        out.push(["POLY",id(),0,"",11,0,[...ps[0],"L",...ps.slice(1).flat(),...ps[0]],0]);add("Board outline",loop.some(s=>s.kind==="arc")?"approximated":"kept",loop.some(s=>s.kind==="arc")?"Curved segments exported as a closed polyline.":undefined);
      }
      const rows=[...header("PCB","1.8",{editorVersion:"2.2",importFlag:0}),["CANVAS",0,0,"mil",5,5,5,5,1,1,2,0,5]];
      const own=spare.names();
      for(const l of [...usedLayers].filter(l=>!own.has(l)).sort((a,b)=>a-b)){const title=titles[l] || "INNER_"+(l-14);rows.push(["LAYER",l,title,title,3,palette[l] || "#bbbbbb",1,palette[l] || "#777777",.5]);}
      for(const [l,name] of own)rows.push(layerRows.get(l) || ["LAYER",l,"CUSTOM",name,3,"#bbbbbb",1,"#777777",.5]);
      // Emit physical layer stack (LAYER_PHYS) when the board carries a stackup, preserving thickness and layer count.
      if(d.stackup?.layers?.length){
        let dielId=360;
        for(const sl of d.stackup.layers){
          if(!(sl.thickness>0))continue;
          const lid=sl.type==="Solder Mask"?(sl.name?.toLowerCase().includes("bottom")?6:5):
            sl.type==="Dielectric"?(++dielId):layerNumber(sl.key);
          if(!lid)continue;
          rows.push(["LAYER_PHYS",lid,sl.material || "",mil(sl.thickness),sl.dk ?? null,sl.df ?? null,1]);
        }
      }
      const rules=c.rules(d);
      if(rules){
        const R=globalThis.WaffleRules, allScope=r=>!R?.kit?.allScope || (R.kit.allScope(r.scope) && R.kit.allScope(r.scope2));
        let gap, width, drill, holeGap;
        for(const r of rules.list || []){
          if(r.enabled===false || !allScope(r))continue;
          if(r.type==="clearance" && r.gap>0 && gap==null){
            gap=r.gap;
            const hKey=R?.clearanceKey?.("poly","hole");
            if(hKey && r.objects?.[hKey]>0)holeGap=r.objects[hKey];
          }
          if(r.type==="width" && r.min>0 && width==null)width=r.min;
          if(r.type==="viaStyle" && r.holeMin>0 && drill==null)drill=r.holeMin;
        }
        if(!rules.list && rules.defaults){
          if(rules.defaults.clearance>0)gap=rules.defaults.clearance;
          if(rules.defaults.trackWidth>0)width=rules.defaults.trackWidth;
          if(rules.defaults.viaDrill>0)drill=rules.defaults.viaDrill;
        }
        let emittedRules=0;
        if(gap>0){ const g=mil(gap); rows.push(["RULE","1","default",1,["mm",[[g]]]]); emittedRules++; }
        if(holeGap>0){ rows.push(["RULE","2","otherClearance",1,{unit:"mm",holeClearance:mil(holeGap)}]); }
        if(width>0){ const w=mil(width); rows.push(["RULE","3","default",1,["mm",w,w,1000]]); emittedRules++; }
        if(drill>0){ rows.push(["RULE","4","default",1,["mm",mil(drill)]]); emittedRules++; }
        const total=rules.list?.length || emittedRules || 1, rest=Math.max(0,total-emittedRules);
        if(emittedRules)add("Board design rules","approximated","Board-wide clearance, track width and via drill rules exported as Pro RULE records.",emittedRules);
        if(rest)add("Board design rules","dropped","Additional scoped or advanced rules are not written to Pro RULE records.",rest);
      }
      for(const name of nets)rows.push(["NET",name,null,null,1,null,0,null]);
      const source=c.source(d),legacy=/(?:^|\/)PCB\/([^/]+)\.epcb$/i.exec(source?.path || "");
      const idPCB=legacy && !meta.pcbs[legacy[1]]?legacy[1]:uuid("pcb/"+d.id);meta.pcbs[idPCB]=d.name;pcbKeys.push({id:idPCB,source:source?.manifest,key:legacy?.[1]});pack("PCB/"+idPCB+".epcb",[...rows,...out]);
    }
    for(const d of docs){doc=d;owner=null;c.check();if(d.kind==="pcb")pcb(d);else schematic(d);owner=null;add(d.kind==="pcb"?"PCB document":"Schematic document","kept");}
    for(const note of spare.notes("EasyEDA"))c.add("Mechanical layer","approximated",boardDocs[0] || docs[0],null,note);
    const groups=Object.keys(meta.schematics);
    const claimedGroups=new Set(),boards=new Map();
    function board(name,value){const base=name;let n=2;while(boards.has(name))name=base+" "+n++;boards.set(name,value);}
    for(const p of pcbKeys) {
      const pair=Object.entries(p.source?.boards || {}).find(([,v])=>v?.pcb===p.key);
      const schematic=(pair && schematicParents.get(p.source)?.get(pair[1].schematic)) || (groups.length===1?groups[0]:null);
      if(schematic)claimedGroups.add(schematic);
      board(pair?.[0] || "Board"+(boards.size+1),{pcb:p.id,...(schematic?{schematic}:{})});
    }
    for(const schematic of groups)if(!claimedGroups.has(schematic))board("Board"+(boards.size+1),{schematic});
    meta.boards=Object.fromEntries(boards);
    const named=[];
    for(let j=1,k=0;j<=seq;j++){do k++;while(keptIds.has("e"+k));named[j]="e"+k;}
    const number=v=>typeof v==="string"?v.replace(/^\u0001(\d+)\u0002$/,(_,j)=>named[j]):Array.isArray(v)?v.map(number):v;
    const members=[{name:"project.json",data:JSON.stringify(meta,null,2)},...files.map(f=>({name:f.name,data:encode(f.rows.map(number))}))];
    return {name:stem+".epro",bytes:WaffleZip.create(members,{date:c.options.date})};
  }
  function write(c) {
    return c.scope==="documents" ? c.docs.map(d=>packageFiles(c,[d],c.stems.get(d.id))) :
      [packageFiles(c,c.docs,c.scope==="document"?c.stems.get(c.docs[0].id):c.safe(c.project.name))];
  }
  return Object.freeze({write});
})();
