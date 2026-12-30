"use strict";

// ODB++ 8.1 product model stackup, EDA, CAD netlist and assembly metadata.
globalThis.WaffleODBData = (() => {
  const G=globalThis;
  const text=rows=>rows.join("\n")+"\n";
  const ascii=value=>String(value??"").replace(/[^\x20-\x7e]/g,"?");
  const netNamePattern=/^[!-:<-~]+$/;
  function field(value,fallback) {
    const s=String(value??"");
    return s ? encodeURIComponent(s.replace(/[\uD800-\uDFFF]/gu,"\uFFFD")).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase()) : fallback;
  }
  const prop=value=>ascii(value).replace(/'/g,"\u0022");
  const xml=value=>ascii(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"})[c]);
  const pos=point=>point.map(n=>String(n/1e6)).join(" ");
  const angle=n=>{
    const d=Number.isFinite(n) ? ((n%360)+360)%360 : 0;
    return String((Math.round(d*1e6)%360e6)/1e6);
  };
  const sorted=(a,b)=>a<b?-1:a>b?1:0;
  function unique(names,name) {
    let value=name,n=1;
    while (names.has(value)) value=name+"_"+ ++n;
    names.add(value);
    return value;
  }
  function netNames(nets) {
    const names=new Set(["$NONE$"]);
    for (const net of nets) {
      if (net.key!=="$NONE$" && netNamePattern.test(net.key)) names.add(net.name=net.key);
    }
    for (const net of nets) {
      if (net.name) continue;
      // Keep every legal native name, even when another name escapes to the same token.
      const escaped=net.key.replace(/[^!-:<-~]/gu,char=>field(char,"%EF%BF%BD"));
      net.name=unique(names,escaped);
    }
  }

  function stackup(schema) {
    const materialMap=new Map(), material=[];
    const materialEntry=(layer,row)=>{
      const baseName=xml(row.material||row.name||layer.name)+" ("+layer.name+")";
      const thickness=String(Math.round((row.thickness||0)*1e6)/1e6);
      const name=materialMap.has(baseName)&&materialMap.get(baseName)!==thickness ? baseName+" "+thickness+"mm" : baseName;
      if (!materialMap.has(name)) {
        const copper=layer.type==="SIGNAL"||layer.type==="POWER_GROUND";
        const dielectric=row.type==="Solder Mask"?' DielectricType="OTHER" OtherSubType="SOLDER_MASK"':
          row.type==="Coverlay"?' DielectricType="OTHER" OtherSubType="COVERLAY"':
          row.type==="Stiffener"?' DielectricType="OTHER" OtherSubType="STIFFENER"':
          row.type==="Adhesive"?' DielectricType="ADHESIVE"':
            ' DielectricType="'+(row.dielectric?.toUpperCase()||"UNDEFINED")+'"';
        const spec=copper?'<Conductor ConductorType="COPPER"/>' :
          row.type==="Surface Finish"?'<Conductor ConductorType="OTHER"/>' : '<Dielectric'+dielectric+'/>';
        materialMap.set(name,thickness);
        material.push('<Material MaterialName="'+name+'">'+spec+
          '<Default_Thickness Thickness="'+thickness+'" Units="MM"/></Material>');
      }
      return name;
    };
    const renderLayers=list=>list.map(({layer,row})=>{
      const name=materialEntry(layer,row);
      const subtype=layer.subtype?' LayerSubType="'+layer.subtype+'"':"";
      return '<Layer LayerName="'+layer.name+'" LayerType="'+layer.type+'" Side="'+layer.side+'"'+subtype+
        '><SpecRef MaterialSpecName="Waffle"><Material MaterialName="'+name+'"/></SpecRef></Layer>';
    });
    const total=schema.materials.reduce((sum,{row})=>sum+(row.thickness||0),0);
    const layers=renderLayers(schema.materials);
    const extra=[];
    let primaryName="PCB", primaryTypeAttr="";
    if (schema.rigidFlex) {
      const cleanStackup=value=>ascii(value).replace(/[\r\n]+/g," ").replace(/;/g,"_").trim();
      const stackupNames=new Set(), stackupById=new Map();
      const mainSub=schema.rigidFlex.substacks[0];
      primaryName=unique(stackupNames,cleanStackup(mainSub?.name)||"PCB");
      primaryTypeAttr=' StackupType="'+(mainSub?.flex?"FLEX":"RIGID")+'"';
      stackupById.set("main",{name:primaryName,thickness:total});
      for (const sub of schema.rigidFlex.substacks.slice(1)) {
        const sName=unique(stackupNames,cleanStackup(sub.name)||cleanStackup(sub.id)||"STACKUP");
        const subTotal=sub.materials.reduce((sum,{row})=>sum+(row.thickness||0),0);
        const subLayers=renderLayers(sub.materials);
        stackupById.set(sub.id,{name:sName,thickness:subTotal});
        extra.push('<Stackup StackupName="'+xml(sName)+'" StackupType="'+(sub.flex?"FLEX":"RIGID")+
          '" StackupThickness="'+Number(subTotal.toFixed(6))+'" Units="MM"><Group GroupName="'+xml(sub.id)+'">',
          ...subLayers,'</Group></Stackup>');
      }
      if (schema.rigidFlex.zones.length) {
        extra.push('<Zones>',
          ...schema.rigidFlex.zones.map(z=>{
            const ref=stackupById.get(z.stackId);
            const sName=ref?.name??cleanStackup(z.stackName);
            const thick=ref?ref.thickness:(z.thickness||0);
            return '<Zone ZoneName="'+xml(z.name)+'" StackupName="'+xml(sName)+
              '" Type="'+(z.flex?"FLEX":"RIGID")+'" Thickness="'+Number(thick.toFixed(6))+'" Units="MM"/>';
          }),
          '</Zones>');
      }
      if (schema.rigidFlex.bends.length) {
        extra.push('<BendAreas>',
          ...schema.rigidFlex.bends.map(b=>'<BendArea BendName="'+xml(b.name)+'"'+
            (b.regionName?' RegionName="'+xml(b.regionName)+'"':"")+
            ' Angle="'+Number((b.angle||0).toFixed(6))+'" Radius="'+Number((b.radius||0).toFixed(6))+
            '" Width="'+Number((b.width||0).toFixed(6))+'" Dynamic="'+(b.dynamic?"true":"false")+'"'+
            (b.order!=null?' FoldOrder="'+b.order+'"':"")+' Units="MM"/>'),
          '</BendAreas>');
      }
    }
    return text(['<?xml version="1.0" encoding="ASCII"?>','<StackupFile Version="8.1" DefaultUnits="MM">',
      '<EdaData CompanyName="Waffle"><Specs><Spec SpecName="Waffle">',...material,
      '</Spec></Specs><Stackup StackupName="'+xml(primaryName)+'"'+primaryTypeAttr+' StackupThickness="'+Number(total.toFixed(6))+'" Units="MM"><Group GroupName="Design">',
      ...layers,'</Group></Stackup>',...extra,'</EdaData></StackupFile>']);
  }

  function variants(project, requested) {
    const V=G.WaffleVariants;
    if (!V || !project.variants?.length) return {project,rows:[],active:""};
    const applied=project.variantApplied;
    if (applied===null) {
      // A resolved base design still has its original part parameters.
      project={...project};
      delete project.variantApplied;
    }
    const active=applied===undefined ? V.current(project,requested)?.id : applied?.id;
    const rows=project.variants.flatMap((variant,index)=>{
      // A pre-resolved design only retains the part data of the selected variant.
      if (applied && variant.id!==applied.id) return [];
      const token="v"+(index+1)+"_"+variant.name.toLowerCase().replace(/[^a-z0-9_]+/g,"_").slice(0,12);
      return [{variant,token,fits:V.resolve(project,variant.id)}];
    });
    return {project,rows,active:rows.find(row=>row.variant.id===active)?.token||""};
  }
  function assembly(assemblyModel, components, files, root, board) {
    if (!components.length) return;
    const B=G.WaffleBOM, {paramKey}=G.Waffle.partParameters;
    for (const {variant,token} of assemblyModel.rows) {
      // A panel step holds the parts of the boards it draws itself, the flipped ones.
      const included=new Map();
      for (const id of new Set(components.map(c=>c.board))) {
        const bom=B.collect(assemblyModel.project,{source:"pcb",board:id,variant:variant.id});
        for (const entry of bom.parts) for (const instance of entry.instances||[entry]) included.set(id+"\0"+instance.id,entry);
      }
      const grouped=new Map(), refs=[], numbers=new Set();
      for (const c of components) {
        const entry=included.get(c.board+"\0"+c.item.id);
        if (!entry) continue;
        const {mpn,manufacturer,comment,params}=entry;
        const cpn=params.CPN||params["CUSTOMER PART NUMBER"]||mpn||comment||c.partNumber;
        const ratings=entry.def?.generic?.fields?.map(key=>params[paramKey(key)]??"")||[];
        const key=JSON.stringify([c.pkg.number,cpn,mpn,manufacturer,comment,ratings]);
        if (!grouped.has(key)) grouped.set(key,{number:unique(numbers,field(cpn,"unassigned")),qty:0,package:c.pkg.name,
          mpn,manufacturer,description:entry.description||comment});
        const group=grouped.get(key);
        group.qty++;
        refs.push("REF "+c.ref,"CPN "+group.number);
      }
      const parts=[], manufacturer=[];
      for (const v of grouped.values()) {
        parts.push("CPN "+v.number,"IPN","DSC "+ascii(v.description),"PKG "+v.package,"QNT "+v.qty);
        if (v.mpn) manufacturer.push("CPN "+v.number,"MPN "+ascii(v.mpn),v.manufacturer?"VND "+ascii(v.manufacturer):"VND","QLF 0","CHS 1");
      }
      const bomPath=root+"boms/"+token+"/";
      files.set(bomPath+"files",null);
      files.set(bomPath+"bom",text(["HEADER","BRD "+ascii(board.name),"REV "+ascii(variant.name),
        "HEADER_END","RD_CPN",...refs,"RD_CPN_END","CPN_MPN",...manufacturer,"CPN_MN_END","CP",...parts,"CP_END","FILE_END"]));
    }
  }

  function electrical(model,schema,xy,assemblyModel,featureIds,settings,films) {
    const {Waffle:A,WaffleFabOutputs:F}=G;
    const {parameters,fieldOf}=A.partParameters;
    const readParams=G.WaffleVariants?.appliedParameters(model.project,model.defs)||parameters;
    const cmps={T:[],B:[]}, packages=new Map(), parcelFast=new Map(), packageNames=new Set(), toes=new Map(), toesByPad=new Map(), nets=new Map();
    const surfacePads=new Map(), drilledPads=new Map(), drilledSources=new Map(), holePoints=[];
    const regions=G.WaffleLayers?.regionsOf?.(model.doc)||null;
    const stackIndex=new Map(model.stack.map((k,i)=>[k,i]));
    const sourceKey=obj=>obj?.sourceId!=null?(obj.instance==null?"":String(obj.instance)+"\0")+String(obj.sourceId):null;
    const padIdentityKey=(inst,partId,padIndex)=>partId!=null&&padIndex!=null?(inst==null?"":String(inst)+"\0")+String(partId)+"\0"+String(padIndex):null;
    const drillCentres=regions?new Map(model.drills.map(h=>[sourceKey(h),h.at]).filter(([k])=>k!=null)):null;
    const localCopperAt=pt=>{
      const reg=regions?.regionAt?.(pt);
      return reg?.copper?.length?reg.copper:model.stack;
    };
    const maskOpts=settings||F.settle({}), maskFilms={T:[],D:[]};
    for (const layer of schema.layers) {
      if (layer.type!=="SOLDER_MASK") continue;
      // Coverlay layers in model.layers hold the positive polyimide sheet (holes = openings),
      // whereas odb.js plots model.flex.layers' opening polygons. Index those openings directly.
      const source=layer.subtype==="COVERLAY"
        ? (model.flex?.layers?.find(f=>f.key===layer.key)?.openings||[]).map(op=>({t:"region",points:op.poly}))
        : films?.get(layer.key);
      maskFilms[layer.side==="TOP"?"T":"D"].push(F.maskIndex(model,layer.key,maskOpts,source));
    }
    const pointKey=at=>pos(xy.raw(at));
    const padKey=(feature,at)=>JSON.stringify([feature.ref??"",feature.pin??"",at]);
    const backdrills=new Map();
    for (const h of model.drills) if (h.backdrill) {
      const k=pointKey(h.at);
      let sides=backdrills.get(k);
      if (!sides) backdrills.set(k, sides=new Set());
      sides.add(h.backdrill);
    }
    function netOf(name) {
      const key=name==null||name===""?"":String(name);
      if (!nets.has(key)) nets.set(key,{key,number:nets.size,name:key?"":"$NONE$",subnets:[],trace:null,plane:null,vias:new Map()});
      return nets.get(key);
    }
    netOf("");
    function surface(points) {
      const ring=[];
      for (const p of points) {
        const q=xy.local(p);
        if (!ring.length || ring[ring.length-1][0]!==q[0] || ring[ring.length-1][1]!==q[1]) ring.push(q);
      }
      if (ring.length>1 && ring[0][0]===ring[ring.length-1][0] && ring[0][1]===ring[ring.length-1][1]) ring.pop();
      if (ring.length<3) return null;
      const ox=BigInt(Math.round(ring[0][0])), oy=BigInt(Math.round(ring[0][1]));
      let twice=0n;
      for (let i=0; i<ring.length; i++) {
        const a=ring[i], b=ring[(i+1)%ring.length];
        twice+=(BigInt(Math.round(a[0]))-ox)*(BigInt(Math.round(b[1]))-oy)-(BigInt(Math.round(b[0]))-ox)*(BigInt(Math.round(a[1]))-oy);
      }
      if (twice===0n) return null;
      // ODB++ 8.1: island CT contours must be CW in Y-up (signed area < 0).
      if (twice>0n) ring.reverse();
      let start=0;
      for (let i=1; i<ring.length; i++) {
        if (ring[i][0]<ring[start][0] || (ring[i][0]===ring[start][0] && ring[i][1]<ring[start][1])) start=i;
      }
      const ordered=start ? [...ring.slice(start),...ring.slice(0,start)] : ring;
      return text(["CT","OB "+pos(ordered[0])+" I",...ordered.slice(1).map(q=>"OS "+pos(q)),"OS "+pos(ordered[0]),"OE","CE"]).trimEnd();
    }
    function resolvedPadLand(pad,side) {
      const RL=G.WaffleResolvedLand;
      if (!RL?.geometry) return pad;
      const layer=!pad.layer||pad.layer==="Multi"?(side||"Top"):pad.layer;
      return RL.film(pad,layer,model.stack)||RL.geometry(pad,layer,model.stack)||pad;
    }
    function isElectricalPad(pad,parent) {
      if (!F.isElectricalPad(model,pad,parent)) return false;
      const g0=resolvedPadLand(pad,parent?.layer==="Bottom"?"Bottom":"Top");
      const d=pad.drill||0, w=g0.w||g0.diameter||pad.w||pad.diameter||d, h=g0.h||g0.diameter||pad.h||pad.diameter||d;
      return w>0&&h>0&&Number(xy.dimension(w))>0&&Number(xy.dimension(h))>0;
    }
    function padOutlineData(pad,side="Top") {
      const g0=resolvedPadLand(pad,side);
      const w=g0.w||g0.diameter||pad.drill, h=g0.h||g0.diameter||pad.drill;
      if (!(w>0&&h>0)) return null;
      const px=g0.x??pad.x, py=g0.y??pad.y, pa=g0.angle??pad.angle??0;
      const shape=F.padShape(g0.shape,w,h)||"rect", g=F.padGeom(shape,w,h,pa,g0);
      const rotated=F.padOutline(g).map(q=>A.rotate(q,g.angle)).map(q=>[q[0]+px,q[1]+py]);
      const outline=shape==="circle" ? (Number(xy.dimension(w/2))>0 ? "CR "+pos(xy.local([px,py]))+" "+xy.dimension(w/2) : null) : surface(rotated);
      return outline ? {rotated,outline,center:[px,py]} : null;
    }
    function parcel(part) {
      const {def,fp:own,item}=part, M=A.pcbMirror, base=M.original(def,model.defs), bottom=part.side==="Bottom";
      const canFast=own===def.footprint && !(own.pads||[]).some(p=>p.drill>0 && p.plated===undefined && !p.number);
      const fastKey=canFast ? def.id+"\0"+(own.name||"")+"\0"+(bottom?"B":"T") : null;
      if (fastKey && parcelFast.has(fastKey)) return parcelFast.get(fastKey);
      const fp=M.drawing(own,def,model.defs,bottom);
      const points=[], pins=[], pinNames=new Set();
      for (let idx=0; idx<(fp.pads||[]).length; idx++) {
        const pad=fp.pads[idx], srcPad=own.pads?.[idx]||pad;
        if (!isElectricalPad(srcPad,item)) continue;
        const data=padOutlineData(pad,"Top");
        if (!data) continue;
        points.push(...data.rotated);
        const rawNumber=pad.number==null?"":String(pad.number).trim();
        pins.push({pin:pad, srcIdx:idx, number:unique(pinNames,rawNumber?field(rawNumber,"$NONE$"):"$NONE$"),outline:data.outline,center:data.center});
      }
      for (const shape of fp.shapes||[]) {
        if (shape.kind==="circle" && shape.r>0) points.push([shape.x-shape.r,shape.y-shape.r],[shape.x+shape.r,shape.y+shape.r]);
        else for (const q of shape.points||[]) points.push(q);
      }
      const [minX,minY,maxX,maxY]=points.length?A.bounds(points):[-.5,-.5,.5,.5];
      const box=[minX,-maxY,maxX,-minY].map(xy.dimension);
      const body=["RC "+[minX,-maxY,Math.max(1e-6,maxX-minX),Math.max(1e-6,maxY-minY)].map(xy.dimension).join(" ")];
      for (const row of pins) {
        const p=row.pin, drilled=p.drill>0, blind=drilled&&p.fromLayer&&p.toLayer&&(p.fromLayer!=="Top"||p.toLayer!=="Bottom");
        const fhs=drilled ? xy.dimension(p.drill) : "0";
        const pinPos=drilled ? [p.x,p.y] : (row.center||[p.x,p.y]);
        body.push("PIN "+row.number+" "+(blind?"B":drilled?"T":"S")+" "+pos(xy.local(pinPos))+" "+fhs+" E "+(drilled?"T":"S"),row.outline);
      }
      const key=base.id+"\0"+(own.name||"")+"\0"+box.join(" ")+"\0"+body.join("\n");
      let pkg=packages.get(key);
      if (!pkg) {
        const name=unique(packageNames,field(fp.name||base.name,"package_"+(packages.size+1)));
        // Non-essential pitch may be zero for packages with no stated pitch.
        pkg={number:packages.size,name,pins,record:["PKG "+name+" 0 "+box.join(" "),...body]};
        packages.set(key,pkg);
      }
      if (fastKey) parcelFast.set(fastKey,pkg);
      return pkg;
    }
    const names=new Set(), variantLists=new Map();
    function subnet(net,label) {
      const sub={index:net.subnets.length,label,refs:[]};
      net.subnets.push(sub);
      return sub;
    }
    for (const part of model.parts) {
      const {item,def,side}=part, pkg=parcel(part), mirrored=(side==="Bottom")!==Boolean(item.mirror);
      const ref=unique(names,field(item.ref,"component_"+(names.size+1))), boardSide=side==="Bottom"?"B":"T";
      const items=cmps[boardSide], number=items.length, dnp=Boolean(model.dnp?.has(item));
      const {mpn}=fieldOf(readParams(item,def)), partNumber=field(mpn||item.value||def.name,"unassigned");
      // Clockwise from the package, and before the mirroring where it is mirrored.
      const turned=180*(side==="Bottom")-A.pcbMirror.rotation(item,model.defs,def), rotation=angle(turned*(mirrored?-1:1)), orientation=mirrored?"M":"N";
      const members=assemblyModel.rows.filter(({fits})=>fits[G.WaffleVariants.keyOf(item)]?.fitted).map(row=>row.token).join(":");
      if (assemblyModel.rows.length&&!variantLists.has(members)) variantLists.set(members,variantLists.size);
      const attributes=[...(dnp?["0"]:[]),...(variantLists.has(members)?["1="+variantLists.get(members)]:[])];
      const component={item, board:model.panel?.instances[part.instance-1].board.id??model.doc.id, pkg, ref, partNumber,dnp,
        row:["CMP "+[pkg.number,pos(xy.raw([item.x,item.y])),rotation,orientation,ref,partNumber].join(" ")+
          (attributes.length?" ;"+attributes.join(","):""),
          "PRP VALUE '"+prop(item.value)+"'"]};
      for (const [key,value] of Object.entries({...def.parameters,...item.parameters}).sort(([a],[b])=>sorted(a,b))) {
        if (key.toUpperCase()==="VALUE" || value==null || typeof value==="object") continue;
        component.row.push("PRP "+field(key,"property")+" '"+prop(value)+"'");
      }
      const byNumber=new Map();
      for (const pad of part.fp.pads||[]) {
        if (!isElectricalPad(pad,item) || !padOutlineData(pad,side)) continue;
        const id=String(pad.number??"").trim();
        if (!byNumber.has(id)) byNumber.set(id,[]);
        byNumber.get(id).push(pad);
      }
      const RL=G.WaffleResolvedLand, L=G.WaffleLayers;
      for (const [i,{pin,srcIdx,number:pinName}] of pkg.pins.entries()) {
        const rawKey=String(pin.number??""), rawId=rawKey.trim();
        const direct=part.fp.pads?.[srcIdx];
        const p=(direct && isElectricalPad(direct,item) && String(direct.number??"").trim()===rawId && padOutlineData(direct,side))
          ? direct
          : (byNumber.get(rawId)?.length ? byNumber.get(rawId).shift() : pin);
        const padLyr=L.padLayer(item,p), isDrilled=p.drill>0;
        const drillAt=A.world([p.x,p.y],item);
        const padLayers=padLyr==="Multi"?model.stack:(model.stack.includes(padLyr)?[padLyr]:[]);
        const layerCenters=[];
        for (const l of padLayers) {
          if (!L.onLayer(padLyr,l,p)) continue;
          const land=RL?.film?RL.film(p,l,model.stack):null;
          if (land) layerCenters.push({layer:l,at:RL.place(land,item).at});
        }
        const at=isDrilled?drillAt:((layerCenters.find(c=>c.layer===side)||layerCenters[0])?.at||drillAt);
        const net=netOf(item.pinNets?.[rawKey]??item.pinNets?.[rawId]??p.net);
        const sub=subnet(net,"TOP "+[boardSide,number,i].join(" "));
        const pidKey=padIdentityKey(part.instance,item.id,srcIdx);
        if (pidKey) toesByPad.set(pidKey,sub);
        const addToe=(pt,lyr)=>{
          const tk=padKey({ref:item.ref,pin:rawId},pointKey(pt));
          let list=toes.get(tk);
          if (!list) toes.set(tk,list=[]);
          list.push({sub,layer:lyr,pad:p,drill:isDrilled});
        };
        const atKey=pointKey(at);
        addToe(at,padLyr);
        for (const lc of layerCenters) if (pointKey(lc.at)!==atKey) addToe(lc.at,lc.layer);
        component.row.push("TOP "+[i,pos(xy.raw(at)),rotation,orientation,net.number,sub.index,rawId?field(rawId,pinName):"$NONE$"].join(" "));
      }
      items.push(component);
    }
    function pickToe(key,layerKey,forHole) {
      const list=toes.get(key);
      if (!list?.length) return null;
      if (list.length===1) return list[0].sub;
      if (forHole) return (list.find(c=>c.drill) || list[0]).sub;
      const exact=list.filter(c=>c.layer===layerKey);
      if (exact.length===1) return exact[0].sub;
      if (exact.length>1) return (exact.find(c=>!c.sub.refs.length) || exact[0]).sub;
      const multi=list.filter(c=>c.layer==="Multi" && G.WaffleLayers.onLayer("Multi",layerKey,c.pad));
      if (multi.length) return (multi.find(c=>!c.sub.refs.length) || multi[0]).sub;
      return list[0].sub;
    }
    function appendRefs(sub,kind,layer,first,end) {
      for (let i=first;i<end;i++) sub.refs.push("FID "+kind+" "+layer.number+" "+i);
    }
    function viaSubnet(net,at) {
      if (!net.vias.has(at)) net.vias.set(at,subnet(net,"VIA"));
      return net.vias.get(at);
    }
    function graphic(f,layer,first,end) {
      if (end===first) return;
      if (!schema.copper.has(layer.key) || f.fn==="NonConductor" || f.polarity==="clear" || f.t==="clear") return;
      const net=netOf(f.net);
      const at=f.at&&pointKey(f.at), key=at&&padKey(f,at), sk=sourceKey(f);
      const pidKey=padIdentityKey(f.instance,f.partId,f.padIndex);
      const toe=(pidKey&&toesByPad.get(pidKey))||(key&&pickToe(key,layer.key,false));
      if (f.t==="flash" && f.use==="pad" && !f.thermalVia) {
        const regPt=(sk&&drillCentres?.get(sk))||f.at;
        const localCu=localCopperAt(regPt);
        const type=layer.key===localCu[0]?"T":layer.key===localCu[localCu.length-1]?"D":"I";
        const location=JSON.stringify([pidKey||key,layer.number,net.number]);
        if (!surfacePads.has(location)) surfacePads.set(location,{at,place:f.at,source:f,net,type,layer,key,sk});
      }
      if (f.use==="via"||f.thermalVia) {appendRefs(viaSubnet(net,at),"C",layer,first,end);return;}
      if (toe) {appendRefs(toe,"C",layer,first,end);return;}
      const plane=f.t==="pour"||f.t==="region";
      const sub=plane ? (net.plane??=subnet(net,"PLN S E 0")) : (net.trace??=subnet(net,"TRC"));
      // Negative clear-polarity pour holes are geometrical clearances, not conductive features.
      appendRefs(sub,"C",layer,first,plane?first+1:end);
    }
    function hole(hit,layer,first,end) {
      if (end===first || hit.backdrill) return;
      if (!hit.plated) return;
      const at=pointKey(hit.at), key=padKey(hit,at), sk=sourceKey(hit), isVia=Boolean(hit.via||hit.thermalVia);
      if (!isVia) {
        const [a,b]=hit.span||[0,model.stack.length-1];
        const mark=(map,k)=>{
          if (!k) return;
          let spanned=map.get(k);
          if (!spanned) map.set(k,spanned=new Set());
          for (let i=a;i<=b;i++) if (model.stack[i]) spanned.add(model.stack[i]);
        };
        mark(drilledPads,key);
        mark(drilledSources,sk);
      }
      const net=netOf(hit.net), pidKey=padIdentityKey(hit.instance,hit.partId,hit.padIndex);
      const toe=(pidKey&&toesByPad.get(pidKey))||pickToe(key,null,true);
      const sub=!isVia&&toe ? toe : (isVia?viaSubnet(net,at):(net.trace??=subnet(net,"TRC")));
      appendRefs(sub,"H",layer,first,end);
      const backdrill=isVia ? backdrills.get(at) : null;
      const localCu=localCopperAt(hit.at);
      const localTop=stackIndex.get(localCu[0])??0, localBot=stackIndex.get(localCu[localCu.length-1])??(model.stack.length-1);
      const top=hit.span[0]<=localTop&&!backdrill?.has("top");
      const bottom=hit.span[1]>=localBot&&!backdrill?.has("bottom");
      // CADNET points describe contacts accessible in the finished board.
      // Buried holes remain linked to their copper in eda/data.
      if (!top && !bottom) return;
      const type=top&&bottom?"B":top?"T":"D";
      holePoints.push({at,place:hit.at,source:hit,net,type,layer,via:isVia,drill:hit.d});
    }
    // Open where a mask film exposes the point, or a part of the board without a mask has it open; everywhere on a
    // side without such a film.
    const bare={T:F.exposedAt(model,"Top"),D:F.exposedAt(model,"Bottom")};
    const reached=(side,place,source)=>!maskFilms[side].length||maskFilms[side].some(idx=>idx.isOpen([place],source))||bare[side](place);
    function cadPoint({at,place,source,net,type,layer,via,drill}) {
      const radius=drill>0?xy.dimension(drill/2):"0.002";
      const top=type!=="D"&&reached("T",place,source), bottom=type!=="T"&&reached("D",place,source);
      const exposure=type==="I"?"e":type==="B"&&top!==bottom?(top?"s":"p"):top||bottom?"e":"c";
      const uid=(type==="B"||type==="I")&&featureIds.get(layer);
      return [net.number,radius,at,type,via?"m":"e",exposure,
        ...(via?["v"]:[]),...(uid?["ld="+uid]:[])].join(" ");
    }
    function write(files,root) {
      const layers=schema.layers.map(l=>l.name);
      const netList=[...nets.values()];
      netNames(netList);
      const points=[...[...surfacePads.values()].filter(pad=>!drilledPads.get(pad.key)?.has(pad.layer.key)&&!(pad.sk&&drilledSources.get(pad.sk)?.has(pad.layer.key))),...holePoints];
      files.set(root+"eda/data",text([xy.units,"LYR "+layers.join(" "),
        ...netList.flatMap(n=>["NET "+n.name,...n.subnets.flatMap(s=>["SNT "+s.label,...s.refs])]),
        ...[...packages.values()].flatMap(p=>p.record)]));
      for (const [side,list] of Object.entries(cmps)) {
        files.set(root+"layers/comp_+_"+(side==="T"?"top":"bot")+"/components",
          text([xy.units,"@0 .no_pop",...(variantLists.size?["@1 .comp_variant_list"]:[]),
            ...[...variantLists].map(([names,i])=>"&"+i+" "+names),...list.flatMap(c=>c.row)]));
      }
      files.set(root+"netlists/cadnet/netlist",text([xy.units,"H optimize n",
        ...netList.map(n=>"$"+n.number+" "+n.name),"# Netlist points",...points.map(cadPoint)]));
      const components=[...cmps.T,...cmps.B];
      assembly(assemblyModel,components,files,root,model.doc);
      return {components:components.length,nets:nets.size-1,netPoints:points.length,packages:packages.size,
        variants:components.length?assemblyModel.rows.length:0};
    }
    return {graphic,hole,write};
  }
  return Object.freeze({stackup,electrical,variants});
})();
