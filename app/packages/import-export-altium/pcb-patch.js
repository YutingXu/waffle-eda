"use strict";
if (!globalThis.WaffleAltiumRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/altium-records.js"); else if (typeof require === "function") require("../../shared/parsers/altium-records.js"); }

// The importer records the original Altium stream and ordinal on each item. Only
// supported coordinates, dimensions and net/layer fields are rewritten. Unknown
// bytes, including version-specific trailing properties, are copied verbatim.
globalThis.WafflePCBPatch = (() => {
  const R = WaffleAltiumRecords;
  const UNIT = R.TICK; // mm per Altium internal coordinate unit
  const NONE = 0xffff;
  const knownTop = 0x01000001, knownBottom = 0x0100ffff;
  function same(a,b) {
    if(Array.isArray(a)&&Array.isArray(b))return a.length===b.length&&a.every((v,i)=>same(v,b[i]));
    if(a&&b&&typeof a==="object"&&typeof b==="object")return Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]));
    return a===b;
  }
  function fail(record,message){throw Error(record+" — "+message);}
  const fmtCoord=v=>Number.isFinite(v)?String(Math.round(v*1000)/1000):"?";
  function describeItem(item){
    if(!item||typeof item!=="object")return "Object";
    const net=item.net?" ("+item.net+")":"";
    if(item.kind==="part")return "Component "+(item.ref||"unnamed")+(Number.isFinite(item.x)&&Number.isFinite(item.y)?" at ("+fmtCoord(item.x)+", "+fmtCoord(item.y)+" mm)":"");
    if(item.kind==="via")return "Via"+net+(Number.isFinite(item.x)&&Number.isFinite(item.y)?" at ("+fmtCoord(item.x)+", "+fmtCoord(item.y)+" mm)":"");
    if(item.kind==="track")return (item.arc?"Arc":"Track")+(item.layer?" on "+item.layer:"")+net+(item.points?.[0]?" at ("+fmtCoord(item.points[0][0])+", "+fmtCoord(item.points[0][1])+" mm)":"");
    if(item.kind==="pad")return "Pad"+(item.number?" "+item.number:"")+(item.layer?" on "+item.layer:"")+net+(Number.isFinite(item.x)&&Number.isFinite(item.y)?" at ("+fmtCoord(item.x)+", "+fmtCoord(item.y)+" mm)":"");
    if(item.kind==="polygon")return "Copper polygon"+(item.layer?" on "+item.layer:"")+net;
    if(item.kind==="label"||item.kind==="text")return "Text"+(item.text?" “"+String(item.text).slice(0,24)+"”":"")+(item.layer?" on "+item.layer:"")+(Number.isFinite(item.x)&&Number.isFinite(item.y)?" at ("+fmtCoord(item.x)+", "+fmtCoord(item.y)+" mm)":"");
    if(item.kind==="graphic")return "Graphic"+(item.layer?" on "+item.layer:"")+(item.points?.[0]?" at ("+fmtCoord(item.points[0][0])+", "+fmtCoord(item.points[0][1])+" mm)":Number.isFinite(item.x)&&Number.isFinite(item.y)?" at ("+fmtCoord(item.x)+", "+fmtCoord(item.y)+" mm)":"");
    if(item.kind==="wire")return "Wire"+(item.points?.[0]?" at ("+fmtCoord(item.points[0][0])+", "+fmtCoord(item.points[0][1])+" mm)":"");
    if(item.kind==="junction")return "Junction"+(Number.isFinite(item.x)&&Number.isFinite(item.y)?" at ("+fmtCoord(item.x)+", "+fmtCoord(item.y)+" mm)":"");
    if(item.kind==="netlabel")return "Net label"+(item.text?" “"+String(item.text).slice(0,24)+"”":"");
    if(item.kind==="offsheet")return "Off-sheet connector"+(item.text?" “"+String(item.text).slice(0,24)+"”":"");
    if(item.kind==="port")return "Port"+(item.text?" “"+String(item.text).slice(0,24)+"”":"");
    if(item.kind==="power")return "Power port"+(item.text?" “"+String(item.text).slice(0,24)+"”":"");
    if(item.kind==="sheetsymbol")return "Sheet symbol"+(item.name||item.text?" “"+String(item.name||item.text).slice(0,24)+"”":"");
    return (item.kind?item.kind[0].toUpperCase()+item.kind.slice(1):"Object")+net;
  }
  function units(value,record,positive=false){
    const n=Math.round(value/UNIT);
    if(!Number.isFinite(value)||n< -2147483648||n>2147483647||(positive&&n<=0))fail(record,"Value is outside the representable PCB range.");
    return n;
  }
  function boardCopperMap(streams){
    const b=streams.get("board6/data");
    if(!b?.length)return null;
    const rows=propBlocks(b,"board6/data"),fields=R.properties(rows[0].raw,true,true);
    if(fields.LAYER1NAME==null||fields.LAYER32NAME==null)return null;
    const chain=[],seen=new Set();
    for(let id=1;id;id=Number(fields["LAYER"+id+"NEXT"])||0){
      if(seen.has(id)||!(id>=1&&id<=32||id>=39&&id<=54)||fields["LAYER"+id+"NAME"]==null)return null;
      seen.add(id);chain.push(id);
      if(id===32)break;
    }
    if(chain.at(-1)!==32||chain.length<2||chain.length>32)return null;
    const n=chain.length,toByte=new Map(),planes=new Set();
    chain.forEach((id,i)=>{
      const key=i===0?"Top":i===n-1?"Bottom":"Inner "+i;
      toByte.set(key,id);
      if(id>=39)planes.add(key);
    });
    return {chain,toByte,planes};
  }
  function copperCode(layerName,copperMap,allowPlane=false){
    if(!layerName)return null;
    if(copperMap){
      const b=copperMap.toByte.get(layerName);
      if(b!=null)return !allowPlane&&b>=39?null:b;
      if(/^Inner \d+$/.test(layerName))return null;
    }
    return R.pcbCopperCode(layerName);
  }
  function sourceLayerByte(layerName,copperMap,allowPlane=false){
    if(/^(?:Top|Bottom|Inner \d+)$/.test(layerName||""))return copperCode(layerName,copperMap,allowPlane)||0;
    return R.pcbLayerToByte(layerName);
  }
  function sourceLayerName(layerName,copperMap,allowPlane=false){
    if(/^(?:Top|Bottom|Inner \d+)$/.test(layerName||"")){
      const b=copperCode(layerName,copperMap,allowPlane);
      if(!b)return null;
      return b===1?"TOP":b===32?"BOTTOM":b>=39?"PLANE"+(b-38):"MID"+(b-1);
    }
    return R.pcbLayerToName(layerName);
  }
  // Every record of a primitive stream: its geometry block (a pad's fifth block, after its name and
  // three auxiliary blocks; a text's first, before its string), padDetails (a pad's sixth block), and end.
  function primitiveFrames(bytes,type,path){
    const rows=[];
    for(let pos=0;pos<bytes.length;){
      const at=pos;
      if(bytes[pos++]!==type)fail(path,"Unexpected record framing.");
      let geom=blockAt(bytes,pos,path),padDetails=null,nameBlock=null,auxBlocks=null;pos=geom.end;
      if(type===2){
        nameBlock=geom;auxBlocks=[];
        for(let n=0;n<3;n++){const aux=blockAt(bytes,pos,path);auxBlocks.push(aux);pos=aux.end;}
        geom=blockAt(bytes,pos,path);pos=geom.end;
        padDetails=blockAt(bytes,pos,path);pos=padDetails.end;
      }else if(type===5)pos=blockAt(bytes,pos,path).end;
      rows.push({at,end:pos,geom,padDetails,nameBlock,auxBlocks});
    }
    return rows;
  }
  function frames(source,type,path){
    return primitiveFrames(source,type,path).map(row=>{
      const {geom}=row;
      if(geom.size<({1:45,2:60,4:36,5:21}[type]||31))fail(path,"Truncated or unrecognised PCB record.");
      return {pos:geom.start,length:geom.size,row};
    });
  }
  // ------------------------------------------------------------------ net resolver & binary primitive codecs
  // fullRecords: as standalone() has it.
  function createNetResolver(streams,replacements,fullRecords){
    const path="nets6/data";
    const names=WafflePCB.netNames(new Map([...streams,...replacements]),fullRecords);
    const map=indexes(names);
    const usedUids=new Set();
    const netSrc=replacements.get(path)||streams.get(path);
    if(netSrc?.length){
      for(const r of propBlocks(netSrc,path)){
        const u=prop(r.raw,"UNIQUEID",path);
        if(u)usedUids.add(u.toUpperCase());
      }
    }
    return function resolveNet(netName,label,allowAdd=false){
      if(!netName)return NONE;
      if(map.has(netName)){
        const idx=map.get(netName);
        if(!Number.isInteger(idx)||idx>=NONE)fail(label,"Choose one existing unambiguous net or clear the net.");
        return idx;
      }
      if(!allowAdd)fail(label,"Choose one existing unambiguous net or clear the net.");
      if(names.length>=NONE)fail(label,"Maximum number of PCB nets exceeded.");
      const newIdx=names.length;
      let uid,n=0;
      do{uid=R.uniqueId("Waffle/Net/"+netName+"/"+(n++));}while(usedUids.has(uid));
      usedUids.add(uid);
      const recBlock=R.textBlock(R.pcbRecord([
        ["SELECTION","FALSE"],["LAYER","TOP"],["LOCKED","FALSE"],["POLYGONOUTLINE","FALSE"],
        ["USERROUTED","TRUE"],["KEEPOUT","FALSE"],["UNIONINDEX",0],["PRIMITIVELOCK","FALSE"],
        ["NAME",netName],["VISIBLE","TRUE"],["COLOR",7709086],["LOOPREMOVAL","TRUE"],
        ["OVERRIDECOLORFORDRAW","FALSE"],["UNIQUEID",uid]
      ]));
      const cur=replacements.get(path)||streams.get(path)||new Uint8Array(0);
      replacements.set(path,R.concatBytes([cur,recBlock]));
      setHeaderCount(streams,replacements,"nets6",names.length,newIdx+1,true);
      names.push(netName);
      map.set(netName,newIdx);
      return newIdx;
    };
  }
  const PAD_FIELDS=new Set(["x","y","w","h","shape","roundrectRadiusRatio","angle","drill","slotLength","slotAngle",
    "plated","layer","number","net","maskExpansion","pasteExpansion","tent","fabTestpoint","holeOnly","plotLand","stackMode","padStack"]);
  function legacyPadShapeByte(shape,label){
    if(!R.PAD_SHAPE_TO_BYTE[String(shape||"round").toLowerCase()])fail(label,"Unsupported pad shape: "+shape);
    return R.legacyPadShape(shape);
  }
  const isRoundRectShape=R.isRoundRectShape,padCornerPct=R.padCornerPercent;
  function normalizePadLayer(layerName,drill,label,copperMap=null){
    if(drill>0)return 74;
    const b=sourceLayerByte(layerName||"Top",copperMap,false);
    if(!b)fail(label,"Unsupported pad layer: "+layerName);
    return b;
  }
  // A pad of an added footprint, in the shared Pads6 layout (altium-records.js padRecord).
  function buildBinaryPad(o,owner,netIdx,label,copperMap=null){
    const drill=o.drill>0?o.drill:0;
    const layerByte=normalizePadLayer(o.layer,drill,label,copperMap);
    const rawShape=String(o.shape||"round").toLowerCase();
    const isTmb=o.stackMode==="tmb"&&["Top","Mid","Bottom"].every(k=>o.padStack?.[k]);
    if(o.stackMode==="full")fail(label,"Full per-layer pad stacks cannot be written to this Altium source format yet.");
    const top=isTmb?o.padStack.Top:{w:o.holeOnly?0:o.w,h:o.holeOnly?0:o.h,shape:rawShape};
    const rows=isTmb?{top,mid:o.padStack.Mid,bottom:o.padStack.Bottom,tmb:true}:{top};
    for(const row of [rows.top,rows.mid||top,rows.bottom||top])legacyPadShapeByte(row.shape,label);
    return R.padRecord(o,rows,layerByte,{net:netIdx,owner,locked:o.locked===true},(v,positive)=>units(v,label,positive));
  }
  function patchPadFrame(sourceBytes,row,before,after,fields,resolveNet,label,shift,copperMap=null){
    const origGeom=sourceBytes.subarray(row.geom.start,row.geom.end);
    const origDetails=sourceBytes.subarray(row.padDetails.start,row.padDetails.end);
    const geom=new Uint8Array(origGeom),dv=new DataView(geom.buffer);
    let details=new Uint8Array(origDetails);
    const ensureDetails=minLen=>{
      if(details.length<minLen){
        const grown=new Uint8Array(Math.max(596,minLen));
        grown.set(details,0);details=grown;
      }
      return new DataView(details.buffer);
    };
    const fieldSet=new Set(fields);
    if(fieldSet.has("locked"))writeLock(geom,0,after.locked===true);
    if(fieldSet.has("x"))dv.setInt32(13,units(after.x-shift[0],label),true);
    if(fieldSet.has("y"))dv.setInt32(17,units(shift[1]-after.y,label),true);
    if(fieldSet.has("angle"))dv.setFloat64(52,R.mod(-(after.angle||0),360),true);
    if(fieldSet.has("plated")){
      if(geom.length<=60)fail(label,"This pad record is too short for the plated flag.");
      geom[60]=after.plated===false?0:1;
    }
    if(fieldSet.has("tent")){
      geom[1]=(geom[1]&~96)|(after.tent?.top?32:0)|(after.tent?.bottom?64:0);
    }
    if(fieldSet.has("fabTestpoint")){
      const tp=after.fabTestpoint;
      geom[1]=(geom[1]&~0x80)|(tp&&tp!=="Bottom"?0x80:0);
      geom[2]=(geom[2]&~1)|(tp&&tp!=="Top"?1:0);
    }
    const drill=after.drill>0?after.drill:0;
    const drillChanged=fieldSet.has("drill")||fieldSet.has("slotLength")||fieldSet.has("slotAngle");
    if(drillChanged){
      if(after.drill!==undefined&&(!Number.isFinite(after.drill)||after.drill<0))fail(label,"Pad drill diameter must be non-negative.");
      dv.setInt32(45,units(drill,label),true);
      const hasSlot=drill>0&&Number.isFinite(after.slotLength)&&after.slotLength>drill;
      if(hasSlot){
        const ddv=ensureDetails(596);
        details[262]=2;
        ddv.setInt32(263,units(after.slotLength,label,true),true);
        ddv.setFloat64(267,R.mod(-(after.slotAngle||0),360),true);
      }else if(details.length>=275&&details[262]!==0){
        const ddv=new DataView(details.buffer);
        details[262]=0;ddv.setInt32(263,0,true);ddv.setFloat64(267,0,true);
      }
    }
    if(fieldSet.has("layer")||fieldSet.has("drill")){
      const layerByte=normalizePadLayer(after.layer,drill,label,copperMap);
      geom[0]=layerByte;
      if(geom.length>=118&&dv.getUint32(114,true)!==0){
        const v7=R.v7LayerId(layerByte);
        if(!v7)fail(label,"The extended pad layer mapping is unavailable.");
        dv.setUint32(114,v7,true);
      }
    }
    const geomSizeChanged=fieldSet.has("w")||fieldSet.has("h")||fieldSet.has("shape")||fieldSet.has("roundrectRadiusRatio")||
      fieldSet.has("holeOnly")||fieldSet.has("plotLand")||fieldSet.has("stackMode")||fieldSet.has("padStack");
    if(geomSizeChanged){
      if(origGeom.length>62&&origGeom[62]>1)fail(label,"Editing a pad with a full per-layer pad stack requires editing in Altium.");
      if(after.stackMode==="full")fail(label,"Full per-layer pad stacks cannot be written to this Altium source format yet.");
      const isTmb=after.stackMode==="tmb"&&["Top","Mid","Bottom"].every(k=>after.padStack?.[k]);
      if((isTmb||fieldSet.has("stackMode")||fieldSet.has("padStack"))&&geom.length<=62)
        fail(label,"This pad record is too short for pad stack mode changes.");
      if(isTmb){
        geom[62]=1;
        const {Top:topR,Mid:midR,Bottom:botR}=after.padStack;
        for(const [r,off] of [[topR,21],[midR,29],[botR,37]]){
          if(r.w<0||r.h<0||Boolean(r.w)!==Boolean(r.h))fail(label,"Invalid TMB pad stack dimensions.");
          dv.setInt32(off,units(r.w,label),true);dv.setInt32(off+4,units(r.h,label),true);
        }
        geom[49]=legacyPadShapeByte(topR.shape,label);
        geom[50]=legacyPadShapeByte(midR.shape,label);
        geom[51]=legacyPadShapeByte(botR.shape,label);
        const anyRR=[topR,midR,botR].some(r=>isRoundRectShape(r.shape));
        if(anyRR||details.length>=596){
          if(anyRR)ensureDetails(596);
          const setRR=(idx,r)=>{
            if(isRoundRectShape(r.shape)){details[532+idx]=9;details[564+idx]=padCornerPct(after,r);}
            else{details[532+idx]=0;details[564+idx]=0;}
          };
          setRR(0,topR);for(let k=1;k<=30;k++)setRR(k,midR);setRR(31,botR);
        }
      }else{
        if(geom.length>62)geom[62]=0;
        const pw=after.holeOnly?0:after.w,ph=after.holeOnly?0:after.h;
        if(!after.holeOnly&&(!(pw>0)||!(ph>0)))fail(label,"Pad copper dimensions must be positive.");
        const wt=units(pw,label),ht=units(ph,label);
        dv.setInt32(21,wt,true);dv.setInt32(25,ht,true);
        dv.setInt32(29,wt,true);dv.setInt32(33,ht,true);
        dv.setInt32(37,wt,true);dv.setInt32(41,ht,true);
        const lb=legacyPadShapeByte(after.shape,label);
        geom[49]=lb;geom[50]=lb;geom[51]=lb;
        if(isRoundRectShape(after.shape)){
          ensureDetails(596);
          const pct=padCornerPct(after,after);
          for(let k=0;k<32;k++){details[532+k]=9;details[564+k]=pct;}
        }else if(details.length>=596){
          for(let k=0;k<32;k++){details[532+k]=0;details[564+k]=0;}
        }
      }
    }
    if(fieldSet.has("maskExpansion")){
      if(geom.length<103)fail(label,"This pad record is too short for manual solder mask expansion.");
      if(Number.isFinite(after.maskExpansion)){
        const exp=units(after.maskExpansion,label);
        dv.setInt32(90,exp,true);geom[102]=2;
        if(geom.length>=125&&geom[120]===1){dv.setInt32(121,exp,true);geom[120]=0;}
      }else{
        dv.setInt32(90,0,true);geom[102]=1;
        if(geom.length>=125&&geom[120]===1){dv.setInt32(121,0,true);geom[120]=0;}
      }
    }
    if(fieldSet.has("pasteExpansion")||(fieldSet.has("drill")&&drill>0&&geom.length>=103&&geom[101]===2)){
      if(geom.length<103)fail(label,"This pad record is too short for manual paste mask expansion.");
      if(Number.isFinite(after.pasteExpansion)&&!drill){dv.setInt32(86,units(after.pasteExpansion,label),true);geom[101]=2;}
      else{dv.setInt32(86,0,true);geom[101]=1;}
    }
    if(fieldSet.has("net")){
      const netIdx=resolveNet(after.net||"",label,true);
      dv.setUint16(3,netIdx,true);
    }
    const nameBytes=fieldSet.has("number")?R.shortStringBytes(after.number??""):sourceBytes.subarray(row.nameBlock.start,row.nameBlock.end);
    const aux=row.auxBlocks.map(b=>sourceBytes.subarray(b.start,b.end));
    const full=R.typedRecord(2,nameBytes,...aux,geom,details);
    const origSlice=sourceBytes.subarray(row.at,row.end);
    const changed=full.length!==origSlice.length||full.some((v,i)=>v!==origSlice[i]);
    return {bytes:full,changed};
  }
  // Whether a pad with a land per layer has a new size or shape of its own that no reader of the file finds: Altium keeps the
  // lands alone, and the first of them is read as the pad's own (pcb-import.js stackPad), or the hole where no layer has one.
  function ownLandLost(before,after){
    if(after.stackMode!=="tmb"||!after.padStack)return false;
    const own=p=>[Math.round(p.w/UNIT),Math.round(p.h/UNIT),R.legacyPadShape(p.shape),isRoundRectShape(p.shape)&&padCornerPct(after,p)].join();
    const {Top,Mid,Bottom}=after.padStack,first=[Top,Mid,Bottom].find(r=>r?.w>0)||{...Top,w:after.drill,h:after.drill};
    return own(after)!==own(before)&&own(after)!==own(first);
  }
  const types={arcs6:1,pads6:2,vias6:3,tracks6:4,texts6:5,fills6:6,regions6:11,shapebasedregions6:11,componentbodies6:12,shapebasedcomponentbodies6:12};
  // The flags byte at offset 1 of every primitive header: bit 2 set means unlocked (WafflePCB.primitiveLocked).
  function writeLock(bytes,base,locked){bytes[base+1]=locked?bytes[base+1]&~4:bytes[base+1]|4;}
  const yes=s=>/^(true|t|1)$/i.test(s||"");
  function indexes(names){
    const result=new Map();
    names.forEach((name,i)=>result.set(name,result.has(name)?null:i));
    return result;
  }
  function layerIds(data,rows,copperMap=null,v7Offset=41){
    const byLayer=new Map([[1,knownTop],[32,knownBottom]]);
    if(copperMap)for(const b of copperMap.toByte.values())if(b>=2&&b<=31)byLayer.set(b,R.v7LayerId(b));
    for(const {pos,length} of rows){
      const old=data.getUint8(pos);
      if(old<1||old>32)continue;
      if(!byLayer.has(old))byLayer.set(old,0);
      const v7=length>=v7Offset+4?data.getUint32(pos+v7Offset,true):0;
      if(!v7)continue;
      const previous=byLayer.get(old);
      if(Math.floor(v7/65536)!==0x100||(previous!==0&&previous!==v7))byLayer.set(old,null);
      else byLayer.set(old,v7);
    }
    return byLayer;
  }
  // How far a surface pad's copper, which its x and y give, is from its record's place, in mm (pcb-import.js offsetLands).
  // Only edits that leave the copper there can be written. A component's drilled pad has its hole there, and its lands stay behind.
  function landShift(bytes,row,fields,label){
    const {geom,padDetails:d}=row,v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    if(!(d?.size>=531))return [0,0];
    const drilled=v.getInt32(geom.start+45,true)>0,x=v.getInt32(d.start+275,true),y=v.getInt32(d.start+403,true);
    if(drilled?v.getUint16(geom.start+7,true)===NONE||bytes.subarray(d.start+275,d.start+531).every(b=>!b):!x&&!y)return [0,0];
    if(fields.some(k=>!SHIFTED_EDITS.has(k)||drilled&&(k==="x"||k==="y")))fail(label,"Moving, turning or reshaping a pad with its copper off its centre requires editing in Altium.");
    return drilled?[0,0]:Waffle.rotate([x*UNIT,-y*UNIT],-v.getFloat64(geom.start+52,true));
  }
  const SHIFTED_EDITS=new Set(["x","y","locked","net","number","maskExpansion","pasteExpansion","tent","fabTestpoint"]);
  // fullRecords: the import that is edited read each layer's lands and offsets (sourceRecordVersion).
  function standalone(streams,edits,fullRecords=false){
    const replacements=new Map(),changes=[],groups=new Map(),seen=new Set();
    const names=WafflePCB.netNames(streams,fullRecords),nets=indexes(names);
    const copperMap=boardCopperMap(streams);
    let resolveNet=null;
    const netResolver=()=>{resolveNet??=createNetResolver(streams,replacements,fullRecords);return resolveNet;};
    let twins;
    function group(path,type,layerV7=0){
      if(!groups.has(path)){
        const source=streams.get(path);if(!source)fail(path,"Source stream is missing.");
        const rows=frames(source,type,path),bytes=new Uint8Array(source),data=new DataView(bytes.buffer);
        groups.set(path,{source,bytes,data,rows,touched:[],rebuilt:new Map(),layerIds:layerV7?layerIds(data,rows,copperMap,layerV7):null});
      }
      return groups.get(path);
    }
    const touch=(g,index)=>{const {pos,length}=g.rows[index];if(!g.touched.includes(index)&&g.bytes.subarray(pos,pos+length).some((value,n)=>value!==g.source[pos+n]))g.touched.push(index);};
    for(const {before,after,label:editLabel} of edits){
      const record=before?.sourceRecord,label=editLabel||describeItem(before);
      if(!record||after?.sourceRecord!==record||seen.has(record))fail(label,"Missing, repeated or changed source identity.");
      seen.add(record);
      const fields=[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>k!=="id"&&k!=="sourceRecord"&&!same(before[k],after[k]));
      if(!fields.length)continue;
      const match=/^((tracks6|vias6|arcs6|pads6|texts6|fills6|regions6|shapebasedregions6)\/data)#(0|[1-9]\d*)$/.exec(record);
      if(!match)fail(label,"Only existing standalone copper tracks, pads, vias, and standalone arcs support native changes. Undo this edit, or export as KiCad / Save as Waffle project.");
      const section=match[2],track=section==="tracks6",arc=section==="arcs6",via=section==="vias6",pad=section==="pads6",type=types[section];
      // Every free primitive keeps its lock in its header; tracks, arcs, vias and pads have editable geometry here.
      const shaped=fields.filter(k=>k!=="locked");
      const line=track&&before.kind==="graphic"&&!before.closed&&!before.fill&&before.points?.length===2;
      const supported=arc?(before.kind==="track"?["arc","points","width","net","layer"]:["arc","points","width","net"]):track?(line?["width","net","points"]:["width","net","points","layer"]):via?["x","y","net","diameter","drill","tent","maskExpansion"]:pad?[...PAD_FIELDS]:[];
      if(shaped.length&&((arc?!["graphic","track"].includes(before.kind):track?(!line&&before.kind!=="track"):via?before.kind!=="via":pad?before.kind!=="pad":true)||shaped.some(k=>!supported.includes(k))))fail(label,"Unsupported source edit ("+fields.join(", ")+"). Undo this edit, or export as KiCad / Save as Waffle project.");
      const path=match[1],index=Number(match[3]);
      const g=group(path,type,track?41:arc?52:0),frame=g.rows[index];
      if(!frame)fail(label,"Source record is missing.");
      const {pos,length,row}=frame, d=g.data;
      const byte=k=>d.getUint8(pos+k),short=k=>d.getUint16(pos+k,true),int=k=>d.getInt32(pos+k,true),u32=k=>d.getUint32(pos+k,true);
      const setInt=(offset,n)=>d.setInt32(pos+offset,n,true);
      const requireSame=(ok)=>{if(!ok)fail(label,"Record fields differ from the source import.");};
      if(pad&&shaped.length){
        if(short(7)!==NONE||short(5)!==NONE)fail(label,"Owned or polygon-generated copper requires editing in Altium. Undo this edit, or export as KiCad / Save as Waffle project.");
        const oldNet=short(3);requireSame((before.net||"")===(oldNet===NONE?"":names[oldNet]||"Net "+oldNet));
        const shift=fullRecords?landShift(g.source,row,fields,label):[0,0];
        requireSame(units(before.x-shift[0],label)===int(13)&&units(shift[1]-before.y,label)===int(17));
        if(fields.includes("locked"))requireSame(WafflePCB.primitiveLocked(g.bytes,pos)===(before.locked===true));
        const patched=patchPadFrame(g.source,row,before,after,fields,netResolver(),label,shift,copperMap);
        if(patched.changed){
          g.rebuilt.set(row.at,{end:row.end,record:patched.bytes});
          if(!g.touched.includes(index))g.touched.push(index);
          for(const field of fields)changes.push({record,object:label,field,before:before[field],after:after[field]});
        }
        continue;
      }
      if(fields.includes("locked")){
        requireSame(WafflePCB.primitiveLocked(g.bytes,pos)===(before.locked===true));
        writeLock(g.bytes,pos,after.locked===true);
        // One region is stored twice, as its tessellation and as its shape: both carry the lock.
        if(type===11){
          twins??=WafflePCB.regionTwins(streams,fullRecords);
          const flat=section==="regions6",pair=twins?.find(t=>(flat?t.flat:t.shape)===index);
          if(!pair)fail(label,"The paired region records are ambiguous.");
          const other=flat?pair.shape:pair.flat;
          if(other!=null){
            const t=group(flat?"shapebasedregions6/data":"regions6/data",11,0),at=t.rows[other]?.pos;
            if(at==null||WafflePCB.primitiveLocked(t.bytes,at)!==(before.locked===true))fail(label,"The paired region records differ in their lock.");
            writeLock(t.bytes,at,after.locked===true);touch(t,other);
          }
        }
      }
      if(shaped.length){
      if(short(7)!==NONE||short(5)!==NONE)fail(label,"Owned or polygon-generated copper requires editing in Altium. Undo this edit, or export as KiCad / Save as Waffle project.");
      if(track&&((byte(1)&2)!==0||(byte(2)&2)!==0||(length>=40&&u32(36)!==0)))fail(label,"Polygon, keepout and union tracks require editing in Altium. Undo this edit, or export as KiCad / Save as Waffle project.");
      const oldNet=short(3);requireSame(before.net===(oldNet===NONE?"":names[oldNet]||"Net "+oldNet));
      if(arc){
        const s=Waffle.pathArc(before),rawG=Waffle.pathArc(after);
        if(!s||!rawG)fail(label,"A native Altium arc needs one circular path.");
        const arcGeom=rawG.ccw?rawG:{...rawG,start:rawG.end,end:rawG.start,ccw:true};
        // At 45 (u16) a polygon outline's arc keeps its sub-polygon index; an arc's union word is the u32 at 48.
        if(![56,60].includes(length)||(byte(1)&2)||short(45)!==0||u32(48)!==0)fail(label,"This arc has an unsupported layout or belongs to a polygon or union.");
        const signedRadius=int(21),shift=signedRadius<0?180:0;
        const angle=k=>d.getFloat64(pos+k,true)+shift;
        requireSame(s.ccw && units(s.c[0],label)===int(13) && units(-s.c[1],label)===int(17) &&
          units(s.r,label,true)===Math.abs(signedRadius) && units(before.width,label)===int(41) &&
          (s.start===angle(25)||s.start===Waffle.projectNumber(angle(25))) && (s.end===angle(33)||s.end===Waffle.projectNumber(angle(33))));
        if(fields.includes("arc")){
          setInt(13,units(arcGeom.c[0],label));setInt(17,units(-arcGeom.c[1],label));
          setInt(21,(signedRadius<0?-1:1)*units(arcGeom.r,label,true));
          d.setFloat64(pos+25,arcGeom.start-shift,true);d.setFloat64(pos+33,arcGeom.end-shift,true);
        }
        if(fields.includes("width"))setInt(41,units(after.width,label,true));
        if(fields.includes("layer")){
          const next=copperCode(after.layer,copperMap),old=byte(0),extended=length>=56&&u32(52);
          if(!next||(!g.layerIds.has(next)&&![1,32].includes(next)))fail(label,"The target copper layer has no source mapping.");
          if(extended){
            if(g.layerIds.get(old)!==extended||!g.layerIds.get(next))fail(label,"The extended copper layer mapping is ambiguous.");
            d.setUint32(pos+52,g.layerIds.get(next),true);
          }
          d.setUint8(pos,next);
        }
      }else if(track){
        if(!Array.isArray(after.points)||after.points.length!==2||after.points.some(p=>!Array.isArray(p)||p.length!==2))fail(label,"A native track must have exactly two endpoints (multi-segment rerouted tracks cannot be written to this Altium source format yet). Undo this edit, or export as KiCad / Save as Waffle project.");
        requireSame(Array.isArray(before.points)&&before.points.length===2&&(line||copperCode(before.layer,copperMap)===byte(0))&&units(before.width,label,true)===int(29));
        let points=[];
        for(let i=0;i<2;i++){
          const x=13+8*i,y=x+4;
          requireSame(units(before.points[i][0],label)===int(x)&&units(-before.points[i][1],label)===int(y));
          if(!after.points[i].every(Number.isFinite))fail(label,"Endpoint coordinates must be finite numbers.");
          points.push([units(after.points[i][0],label),units(-after.points[i][1],label)]);
        }
        if(fields.includes("points")){
          if(same(points[0],points[1]))fail(label,"A native track needs distinct endpoints.");
          for(let i=0;i<2;i++){setInt(13+8*i,points[i][0]);setInt(17+8*i,points[i][1]);}
        }
        if(fields.includes("width"))setInt(29,units(after.width,label,true));
        if(fields.includes("layer")){
          const next=copperCode(after.layer,copperMap),old=byte(0),extended=length>=45&&u32(41);
          if(!next||(!g.layerIds.has(next)&&![1,32].includes(next)))fail(label,"The target copper layer has no source mapping.");
          if(length>36&&length<45)fail(label,"This track uses an unfamiliar extended layer record.");
          if(extended){
            if(g.layerIds.get(old)!==extended||!g.layerIds.get(next))fail(label,"The extended copper layer mapping is ambiguous.");
            d.setUint32(pos+41,g.layerIds.get(next),true);
          }
          d.setUint8(pos,next);
        }
      }else{
        requireSame(units(before.x,label)===int(13)&&units(-before.y,label)===int(17)&&(units(before.diameter,label,true)===int(21)||fullRecords&&length>=203&&byte(74)!==0)&&units(before.drill,label,true)===int(25));
        const diameter=units(after.diameter,label,true),drill=units(after.drill,label,true);
        if(diameter<=drill)fail(label,"Via copper diameter must exceed the finished drill diameter.");
        if(fields.includes("x"))setInt(13,units(after.x,label));
        if(fields.includes("y")){
          if(!Number.isFinite(after.y))fail(label,"Via coordinates must be finite numbers.");
          setInt(17,units(-after.y,label));
        }
        if(fields.includes("drill")||fields.includes("diameter")){
          const old=int(21);
          if(length>74){
            if(length<203||byte(74)!==0)fail(label,"This via has an unsupported per-layer pad stack.");
            for(let i=0;i<32;i++){
              const k=75+i*4,value=int(k);
              if(value!==0&&value!==old)fail(label,"This via has different per-layer copper diameters.");
              if(value===old&&fields.includes("diameter"))setInt(k,diameter);
            }
          }
          if(fields.includes("diameter"))setInt(21,diameter);
          if(fields.includes("drill"))setInt(25,drill);
        }
        if(fields.includes("tent")){
          requireSame(!!(byte(1)&32)===!!before.tent?.top&&!!(byte(1)&64)===!!before.tent?.bottom);
          d.setUint8(pos+1,(byte(1)&~96)|(after.tent?.top?32:0)|(after.tent?.bottom?64:0));
        }
        if(fields.includes("maskExpansion")){
          if(length<67)fail(label,"This via record is too short for manual solder mask expansion.");
          requireSame(before.maskExpansion===undefined?byte(66)!==2:byte(66)===2&&units(before.maskExpansion,label)===int(54));
          if(after.maskExpansion!=null){
            if(!Number.isFinite(after.maskExpansion))fail(label,"Via solder mask expansion must be a finite number.");
            setInt(54,units(after.maskExpansion,label));d.setUint8(pos+66,2);
          }else{setInt(54,0);d.setUint8(pos+66,1);}
        }
      }
      if(fields.includes("net")){
        const net=after.net===""?NONE:nets.get(after.net);
        if(!Number.isInteger(net)||(net>=NONE&&after.net!==""))fail(label,"Choose one existing unambiguous net or clear the net.");
        d.setUint16(pos+3,net,true);
      }
      }
      touch(g,index);
      for(const field of fields)changes.push({record,object:label,field,before:before[field],after:after[field]});
    }
    const records=[];
    for(const path of [...groups.keys()].sort()){
      const group=groups.get(path);
      if(!group.touched.length)continue;
      let out=group.bytes;
      if(group.rebuilt.size){
        const pieces=[];let pos=0;
        for(const [at,{end,record}] of [...group.rebuilt].sort((a,b)=>a[0]-b[0])){pieces.push(out.subarray(pos,at),record);pos=end;}
        pieces.push(out.subarray(pos));
        out=R.concatBytes(pieces);
      }
      replacements.set(path,out);
      for(const index of group.touched.sort((a,b)=>a-b))records.push(path+"#"+index);
    }
    return {records,replacements,changes};
  }
  // A placement consists of an ASCII property record and separate primitives in
  // absolute board coordinates. The binary owner is a component index, never a
  // designator. Refuse an unfamiliar primitive layout before emitting a copy. The record sizes are those of
  // the Altium versions seen; each keeps the same leading layout (coordinates, angle, V7 layer id).
  /** @type {Map<string, [number, number[], number[]]>} */
  const sections=new Map([
    ["arcs6",[1,[56,60],[13]]],["pads6",[2,[120,125,170,171,180,185,186,194,202,212,236],[13]]],
    ["vias6",[3,[209,241,246,299,300,316,321,325,330,343,344,351,360,597,600],[13]]],["tracks6",[4,[45,49],[13,21]]],
    ["texts6",[5,[230,232,240,252],[13]]],["fills6",[6,[46,50],[13,21]]],
    ["texts",[5,[],[]]],["regions6",[11,[],[]]],["shapebasedregions6",[11,[],[]]],
    ["boardregions",[11,[],[]]],["componentbodies6",[12,[],[]]],["shapebasedcomponentbodies6",[12,[],[]]]
  ]);
  const ancillary=new Set(("board6|components6|nets6|rules6|classes6|signalclasses|differentialpairs6|boardoutline|" +
    "connections6|fileversioninfo|layerkindmapping|models|modelsembedded|modelsnoembed|textures|widestrings6|" +
    "advanced placer options6|constraintmanager|design rule checker options6|pin swap options6|" +
    "primitiveparameters|uniqueidprimitiveinformation|embeddedfonts6|lettersgeometry|fromtos6|" +
    "padvialibrary|padvialibrarycache|padvialibrarylinks|unionnames|unionfeatures|smartunions|sharedunion|primitiveguids|" +
    "simbeorcachesection|simberiancachesection|drillmanager|mechanicalpairs|extendedprimitiveinformation|waivedviolations").split("|"));
  function blockAt(bytes,pos,path){
    try{
      const found=WaffleAltiumRecords.frame(bytes,pos,4,["Truncated PCB subrecord length.","Truncated PCB subrecord."]);
      return {start:found.start,end:found.end,size:found.size};
    }catch(error){fail(path,error.message);}
  }
  function rawString(bytes){
    let value="";for(let i=0;i<bytes.length;i+=8192)value+=String.fromCharCode(...bytes.subarray(i,i+8192));return value;
  }
  function propBlocks(bytes,path){
    const records=[];
    for(let pos=0;pos<bytes.length;){
      const block=blockAt(bytes,pos,path);
      if(!block.size)fail(path,"An empty property record makes the component order ambiguous.");
      const raw=rawString(bytes.subarray(block.start,block.end));
      records.push({pos,block,raw});pos=block.end;
    }
    return records;
  }
  function prop(raw,key,path){
    const matches=[...raw.matchAll(new RegExp("(?:^|\\|)"+key+"=([^|\\x00]*)","gi"))];
    if(matches.length>1 || new RegExp("(?:^|\\|)%UTF8%"+key+"=","i").test(raw))fail(path,"Ambiguous "+key+" in the source component.");
    return matches[0]?.[1];
  }
  function ticks(raw,path){
    const match=/^\s*([-+]?(?:\d+\.?\d*|\.\d+))mil\s*$/i.exec(raw||"");
    if(!match)fail(path,"The source placement requires explicit X and Y in mil.");
    return units(Number(match[1])*.0254,path);
  }
  function writeProps(source,records){
    const length=records.reduce((n,r)=>n+4+(r.output??r.raw).length,0);
    const out=new Uint8Array(length),view=new DataView(out.buffer);let pos=0;
    for(const r of records){
      if(r.output===undefined){
        const original=source.subarray(r.pos,r.block.end);out.set(original,pos);pos+=original.length;continue;
      }
      if(r.output.length>0xffffff)fail("Components6","Component property record is too large.");
      view.setUint32(pos,r.output.length,true);out[pos+3]=source[r.pos+3];pos+=4;
      for(let i=0;i<r.output.length;i++)out[pos++]=r.output.charCodeAt(i);
    }
    return out;
  }
  // A source coordinate in mil text, rewritten only where the reader's value round-trips to the same text.
  const milText=n=>(n/10000)+"mil";
  function setProp(raw,key,value,path){
    if(prop(raw,key,path)===undefined)fail(path,"The source record has no "+key+" field.");
    return raw.replace(new RegExp("(^|\\|)("+key+"=)[^|\\x00]*","i"),(_,p,k)=>p+k+value);
  }
  function setOrAppendProp(raw,key,value,path){
    if(prop(raw,key,path)!==undefined)return setProp(raw,key,value,path);
    const hasNul=raw.endsWith("\0"),body=hasNul?raw.slice(0,-1):raw;
    return body+(body.endsWith("|")||!body?"":"|")+key+"="+value+(hasNul?"\0":"");
  }
  function lockProp(raw,before,after,path){
    if(yes(prop(raw,"LOCKED",path))!==(before.locked===true))fail(path,"Record fields differ from the source import.");
    return setProp(raw,"LOCKED",after.locked===true?"TRUE":"FALSE",path);
  }
  const PATCH_META=new Set(["id","sourceRecord","link","sourceLink","channel","copperBasis","sourcePourOver"]);
  const changed=(before,after)=>[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>!PATCH_META.has(k)&&!same(before[k],after[k]));
  // Polygons6 keeps each polygon's lock in its property record.
  function polygonLocks(streams,edits){
    const path="polygons6/data",source=streams.get(path),changes=[],records=[],replacements=new Map();
    if(!source)fail(path,"The Polygons6 stream is missing.");
    const rows=propBlocks(source,path);
    for(const {before,after} of edits){
      const id=before.sourceRecord,label=describeItem(before),m=/^polygons6\/data#(0|[1-9]\d*)$/.exec(id);
      if(!m||after.sourceRecord!==id||!rows[+m[1]])fail(label,"Source polygon is missing.");
      const fields=changed(before,after);
      if(fields.some(f=>f!=="locked"))fail(label,"Only the lock of a source polygon can be written to this Altium source format. Undo this edit, or export as KiCad / Save as Waffle project.");
      if(!fields.length)continue;
      const r=rows[+m[1]];r.output=lockProp(r.raw,before,after,label);
      changes.push({record:id,object:label,field:"locked",before:before.locked,after:after.locked});records.push(id);
    }
    if(records.length)replacements.set(path,writeProps(source,rows));
    return {replacements,records,changes};
  }
  // A footprint's placement change as a map of its board coordinates (ticks): from the old origin to
  // the new one, optionally reflected across X = o[0], then turned by q quarter turns counter-clockwise
  // (Altium's Y is up). Both reflection and quarter turns map the integer tick grid onto itself.
  const FLIP_LAYERS=new Map([[1,32],[32,1],[33,34],[34,33],[35,36],[36,35],[37,38],[38,37]]);
  const V7_LAYER_IDS=new Map(Object.entries(WaffleAltiumRecords.V7_LAYER_BY_BYTE).map(([k,v])=>[Number(k),v]));
  const FLIP_V7_NAMES=new Map([
    ["TOP","BOTTOM"],["BOTTOM","TOP"],
    ["TOPLAYER","BOTTOMLAYER"],["BOTTOMLAYER","TOPLAYER"],
    ["TOPOVERLAY","BOTTOMOVERLAY"],["BOTTOMOVERLAY","TOPOVERLAY"],
    ["TOPPASTE","BOTTOMPASTE"],["BOTTOMPASTE","TOPPASTE"],
    ["TOPSOLDER","BOTTOMSOLDER"],["BOTTOMSOLDER","TOPSOLDER"]
  ]);
  const V7_OFFSET={1:52,2:114,4:41,5:226,6:42};
  function boardInnerFlipMap(streams){
    const b=streams.get("board6/data");
    if(!b?.length)return null;
    const rows=propBlocks(b,"board6/data"),fields=WaffleAltiumRecords.properties(rows[0].raw,true,true);
    const chain=[],seen=new Set();
    for(let id=1;id;id=Number(fields["LAYER"+id+"NEXT"])||0){
      if(seen.has(id)||!(id>=1&&id<=32||id>=39&&id<=54))return null;
      seen.add(id);chain.push(id);
      if(id===32)break;
    }
    if(chain.at(-1)!==32)return null;
    const inners=chain.slice(1,-1);
    if(inners.some(id=>id<2||id>31))return null;
    const map=new Map();
    for(let i=0;i<inners.length;i++)map.set(inners[i],inners[inners.length-1-i]);
    return map;
  }
  function flipLayerByte(old,move,key){
    if(!move.flip)return old;
    if(FLIP_LAYERS.has(old))return FLIP_LAYERS.get(old);
    if(old>=2&&old<=31){
      const mapped=move.innerFlipMap?.get(old);
      if(!mapped)fail(key,"Flipping a footprint with inner-layer primitives requires an unambiguous board layer stack.");
      return mapped;
    }
    if([55,56,73,74].includes(old)||(old>=57&&old<=72))return old;
    fail(key,"Flipping a footprint on layer "+old+" requires editing in Altium.");
  }
  function flipV7(output,geom,offset,oldLayer,newLayer,key){
    if(oldLayer===newLayer||!offset||geom.size<offset+4)return;
    const v7=output.getUint32(geom.start+offset,true);
    if(!v7)return;
    const wantOld=V7_LAYER_IDS.get(oldLayer)??(oldLayer>=2&&oldLayer<=31?0x01000000+oldLayer:null);
    const wantNew=V7_LAYER_IDS.get(newLayer)??(newLayer>=2&&newLayer<=31?0x01000000+newLayer:null);
    if(v7!==wantOld||!wantNew)fail(key,"The extended layer mapping for this flipped primitive is ambiguous.");
    output.setUint32(geom.start+offset,wantNew,true);
  }
  function flipRegionProps(raw,oldLayer,newLayer,key){
    if(oldLayer===newLayer)return raw;
    const v7=prop(raw,"V7_LAYER",key);
    if(v7===undefined)return raw;
    const mapped=FLIP_V7_NAMES.get(v7.trim().toUpperCase());
    if(!mapped)fail(key,"Flipping V7_LAYER="+v7+" requires editing in Altium.");
    return setProp(raw,"V7_LAYER",mapped,key);
  }
  function swapBytes(arr,a,b,len){
    for(let i=0;i<len;i++){const t=arr[a+i];arr[a+i]=arr[b+i];arr[b+i]=t;}
  }
  function rebuildContourRecord(type,bytes,written,at,end,geom,propEnd,raw,props,key){
    if(geom.end!==end)fail(key,"Unfamiliar contour record layout.");
    const size=geom.size-raw.length+props.length,record=new Uint8Array(1+4+size),v=new DataView(record.buffer);
    record[0]=type;v.setUint32(1,size,true);record[4]=bytes[at+4];
    record.set(written.subarray(geom.start,geom.start+22),5);v.setUint32(5+18,props.length,true);
    for(let i=0;i<props.length;i++)record[5+22+i]=props.charCodeAt(i);
    record.set(written.subarray(propEnd,geom.end),5+22+props.length);
    if(size>0xffffff)fail(key,"The contour record is too large.");
    return record;
  }
  function placementMove(o,n,turnDeg,flip,id,label,innerFlipMap){
    const dx=n[0]-o[0],dy=n[1]-o[1];
    const normTurn=((turnDeg%360)+360)%360;
    const q=Math.round(normTurn/90)%4;
    const quarter=sameAngle(normTurn,90*q);
    const hasTurn=quarter?q!==0:Math.abs(normTurn)>1e-9&&Math.abs(normTurn-360)>1e-9;
    const rad=normTurn*Math.PI/180,cos=Math.cos(rad),sin=Math.sin(rad);
    const point=(x,y)=>{
      if(!hasTurn&&!flip)return [x+dx,y+dy];
      let u=x-o[0],v=y-o[1];
      if(flip)u=-u;
      if(quarter){for(let k=0;k<q;k++)[u,v]=[-v,u];}
      else{[u,v]=[u*cos-v*sin,u*sin+v*cos];}
      return [n[0]+u,n[1]+v];
    };
    const pointInt=(x,y)=>{
      const [rx,ry]=point(x,y);
      return quarter?[rx,ry]:[Math.round(rx),Math.round(ry)];
    };
    const turn=a=>{
      const base=flip?-a:a;
      return hasTurn||flip?((base+normTurn)%360+360)%360:a;
    };
    const arcStart=(a,b)=>flip?((180-b+normTurn)%360+360)%360:turn(a);
    return {id,label,q:quarter?q:0,quarter,turnDeg:hasTurn?normTurn:0,hasTurn,flip,dx,dy,point,pointInt,turn,arcStart,innerFlipMap};
  }
  const inRange=(v,key)=>{if(!Number.isInteger(v)||v< -2147483648||v>2147483647)fail(key,"Moving this footprint would exceed PCB coordinate limits.");return v;};
  function moveInts(view,at,move,key){
    const [x,y]=move.pointInt(view.getInt32(at,true),view.getInt32(at+4,true));
    view.setInt32(at,inRange(x,key),true);view.setInt32(at+4,inRange(y,key),true);
  }
  function moveDoubles(view,at,move){
    const [x,y]=move.point(view.getFloat64(at,true),view.getFloat64(at+8,true));
    view.setFloat64(at,x,true);view.setFloat64(at+8,y,true);
  }
  const turnAt=(view,at,move)=>{if(move.hasTurn||move.flip)view.setFloat64(at,move.turn(view.getFloat64(at,true)),true);};
  // An arc's start turns; its end keeps its exact sweep from the start (a full circle stays 360 degrees).
  const turnArc=(view,start,end,move)=>{
    if(!move.hasTurn&&!move.flip)return;
    const a=view.getFloat64(start,true),b=view.getFloat64(end,true),next=move.arcStart(a,b);
    view.setFloat64(start,next,true);view.setFloat64(end,next+(b-a),true);
  };
  // A region or 3D body: a 22-byte header (hole count at 14, property length at 18), its properties,
  // then its contour. A shape-based stream stores the outer contour as 37-byte edges (integer vertex
  // at 1, integer arc centre at 9 when the edge is an arc); holes, and every contour of a flat stream,
  // are counted pairs of doubles (WafflePCB.regionGeometry).
  function moveContour(view,geom,propEnd,extended,move,key){
    const end=geom.end,holes=view.getUint16(geom.start+14,true);let c=propEnd;
    const count=(stride,closure)=>{
      if(c+4>end)fail(key,"Truncated contour.");
      const n=view.getUint32(c,true);c+=4;
      if(n<1||c+(n+closure)*stride>end)fail(key,"Invalid contour vertex count.");
      return n;
    };
    const edges=()=>{
      const n=count(37,1);
      for(let i=0;i<=n;i++,c+=37){
        const kind=view.getUint8(c);
        if(kind>1)fail(key,"Unknown shape-based contour edge.");
        // An arc edge: its centre at 9, radius at 17, start and end angles at 21 and 29.
        moveInts(view,c+1,move,key);if(kind===1){moveInts(view,c+9,move,key);turnArc(view,c+21,c+29,move);}
      }
    };
    if(extended)edges();
    for(let r=extended?1:0;r<=holes;r++){const n=count(16,0);for(let i=0;i<n;i++,c+=16)moveDoubles(view,c,move);}
    // Newer files hold the outline of a flat 3D body a second time, as edges.
    if(!extended&&c<end)edges();
    if(c!==end)fail(key,"Invalid contour length.");
  }
  // A 3D body also places its model in board coordinates (MODEL.2D.X and Y, in mil).
  // A turn goes to MODEL.3D.ROTZ, where Altium keeps it, with any that MODEL.2D.ROTATION holds from an earlier Waffle.
  function moveBodyProps(raw,move,oldLayer,newLayer,key){
    let output=flipRegionProps(raw,oldLayer,newLayer,key);
    const field=name=>new RegExp("(^|\\|)("+name.replace(/\./g,"\\.")+"=)[^|\\x00]*","i");
    const rawX=prop(raw,"MODEL\\.2D\\.X",key),rawY=prop(raw,"MODEL\\.2D\\.Y",key);
    if((rawX===undefined)!==(rawY===undefined))fail(key,"The source placement requires explicit X and Y in mil.");
    if(rawX!==undefined){
      const at=[rawX,rawY].map(text=>{
        const n=ticks(text,key);
        if(milText(n)!==text.trim())fail(key,"The 3D body placement uses an unfamiliar number format.");
        return n;
      });
      const [x,y]=move.pointInt(at[0],at[1]);
      output=output.replace(field("MODEL.2D.X"),(_,p,k)=>p+k+milText(inRange(x,key))).replace(field("MODEL.2D.Y"),(_,p,k)=>p+k+milText(inRange(y,key)));
    }
    if(move.flip){
      const bp=prop(output,"BODYPROJECTION",key);
      if(!/^[01]$/.test(bp||""))fail(key,"The 3D body projection uses an unfamiliar number format.");
      output=setProp(output,"BODYPROJECTION",bp==="1"?"0":"1",key);
    }
    if(move.hasTurn||move.flip){
      const [flat,rotZ]=["2D\\.ROTATION","3D\\.ROTZ"].map(name=>(prop(raw,"MODEL\\."+name,key)||"0").trim());
      if(![flat,rotZ].every(text=>/^-?\d+(?:\.\d+)?$/.test(text)))fail(key,"The 3D body rotation uses an unfamiliar number format.");
      if(prop(raw,"TEXTURE",key))fail(key,"A textured 3D body requires turning in Altium.");
      const digits=text=>(text.split(".")[1]||"").length,turn=(move.flip?180-Number(flat):Number(flat))+move.turnDeg;
      const next=R.bodyRotZ((prop(raw,"MODEL\\.MODELTYPE",key)||"0")==="0",prop(output,"BODYPROJECTION",key)==="1"?"Bottom":"Top",turn,Number(rotZ));
      output=output.replace(field("MODEL.2D.ROTATION"),(_,p,k)=>p+k+(0).toFixed(digits(flat)));
      if(next!==Number(rotZ))output=setOrAppendProp(output,"MODEL.3D.ROTZ",next.toFixed(Math.max(move.quarter?0:3,digits(flat),digits(rotZ))),key);
    }
    // The texture centre places a texture image. A body without one leaves it unused (often a tick of noise).
    if(prop(raw,"TEXTURE",key))for(const name of ["TEXTURECENTERX","TEXTURECENTERY"]){
      const text=prop(raw,name,key);
      if(text!==undefined&&ticks(text,key)!==0)fail(key,"A 3D body with a texture centre requires editing in Altium.");
    }
    return output;
  }
  // Components6 ROTATION in Delphi's float text, " 1.80000000000000E+0002".
  const delphiFloat = R.delphiFloat;
  const sameAngle=(a,b)=>Math.abs(((a-b)%360+540)%360-180)<1e-9;
  function placements(streams,edits,context={}){
    const path="components6/data",source=streams.get(path);
    if(!source)fail(path,"The supported Components6 placement stream is missing.");
    const components=propBlocks(source,path),byOwner=new Set(),moves=new Map(),changes=[],records=[],replacements=new Map();
    const ownerAt=components.map(({raw},index)=>{
      const id=prop(raw,"ID",path),owner=id===undefined?index:Number(id);
      if(id!==undefined && !/^\d+$/.test(id) || !Number.isInteger(owner)||owner<0||owner>=NONE||byOwner.has(owner))fail(path,"Component ownership is ambiguous.");
      byOwner.add(owner);return owner;
    });
    let innerFlipMap;
    for(const {before,after} of edits){
      const id=before.sourceRecord,label=describeItem(before),m=/^components6\/data#(0|[1-9]\d*)$/.exec(id);
      if(!m || after.sourceRecord!==id || !components[+m[1]])fail(label,"Source component is missing.");
      const index=Number(m[1]),owner=ownerAt[index],r=components[index];
      const fields=changed(before,after);
      if(before.kind!=="part" || fields.some(f=>f!=="x"&&f!=="y"&&f!=="locked"&&f!=="angle"&&f!=="layer"&&f!=="boardLabels"&&f!=="hiddenBoardLabels"&&f!=="pinNets"))
        fail(label,"Only X/Y translation, rotation, board-side flips and pin-net edits of an existing footprint are supported. Undo this edit ("+fields.join(", ")+"), or export as KiCad / Save as Waffle project.");
      if(!fields.length)continue;
      let output=r.raw;
      if(fields.includes("locked"))output=lockProp(output,before,after,label);
      for(const field of fields)if(field!=="pinNets")changes.push({record:id,object:label,field,before:before[field],after:after[field]});
      if(fields.includes("x")||fields.includes("y")||fields.includes("angle")||fields.includes("layer")||fields.includes("boardLabels")||fields.includes("hiddenBoardLabels")){
        // The lock is the user's to override (the editor asks first); a union moves as one in Altium.
        if(Number(prop(r.raw,"UNIONINDEX",label)||0)!==0 || Number(prop(r.raw,"GROUPNUM",label)||0)!==0)
          fail(label,"Grouped footprints require editing in Altium. Undo this move, or export as KiCad / Save as Waffle project.");
        const beforeSide=before.layer==="Bottom"?"Bottom":"Top",afterSide=after.layer==="Bottom"?"Bottom":"Top";
        if(after.layer!==undefined&&after.layer!=="Top"&&after.layer!=="Bottom")fail(label,"Footprints can only be placed on Top or Bottom.");
        const flip=beforeSide!==afterSide;
        const layerText=prop(r.raw,"LAYER",label);
        if((/BOTTOM/i.test(layerText||"")?"Bottom":"Top")!==beforeSide)fail(label,"Component layer differs from the source.");
        if(flip)output=setProp(output,"LAYER",afterSide==="Bottom"?"BOTTOM":"TOP",label);
        for(const f of ["boardLabels","hiddenBoardLabels"]){
          if(fields.includes(f)&&(!flip||!Array.isArray(before[f])||!same(after[f],Waffle.pcbMirror.labelRows(before[f]))))
            fail(label,"Changing "+f+" directly requires editing in Altium.");
        }
        const oldX=ticks(prop(r.raw,"X",label),label),oldY=ticks(prop(r.raw,"Y",label),label);
        if(units(before.x,label)!==oldX || units(-before.y,label)!==oldY)fail(label,"Component coordinates differ from the source.");
        const x=units(after.x,label),y=units(-after.y,label);
        const coords={X:x,Y:y};
        for(const key of ["X","Y"]){
          if(coords[key]===(key==="X"?oldX:oldY))continue;
          output=output.replace(new RegExp("(^|\\|)("+key+"=)[^|\\x00]*","i"),(_,p,k)=>p+k+milText(coords[key]));
        }
        // Waffle's angle is clockwise (its Y is down): ROTATION is its negative.
        let turnDeg=0;
        if(fields.includes("angle")||flip){
          const text=prop(r.raw,"ROTATION",label),old=Number(text);
          if(!Number.isFinite(old)||delphiFloat(old)!==text)fail(label,"The source rotation uses an unfamiliar number format.");
          if(!sameAngle(-old,before.angle||0))fail(label,"Component rotation differs from the source.");
          if(!Number.isFinite(after.angle||0))fail(label,"Component rotation must be a finite number.");
          const base=flip?-old:old;
          turnDeg=((-(after.angle||0)-base)%360+360)%360;
          if(Math.abs(turnDeg-360)<1e-12||Math.abs(turnDeg)<1e-12)turnDeg=0;
          // Altium counts from a bottom footprint turned over top to bottom; a flip here holds one turned over left to right.
          const over=Waffle.pcbMirror.turned(context.afterDefs?.get(after.def),context.afterDefs,after)?180:0;
          let nextRot=((base+turnDeg+over)%360+360)%360;
          if(Math.abs(nextRot-360)<1e-12||Math.abs(nextRot)<1e-12)nextRot=0;
          output=setProp(output,"ROTATION",delphiFloat(nextRot),label);
        }
        if(oldX!==x||oldY!==y||turnDeg||flip){
          if(flip&&innerFlipMap===undefined)innerFlipMap=boardInnerFlipMap(streams);
          moves.set(owner,placementMove([oldX,oldY],[x,y],turnDeg,flip,id,label,innerFlipMap));
        }
      }
      if(output!==r.raw){r.output=output;records.push(id);}
    }
    if(!records.length)return {replacements,records,changes};
    for(const [stream,bytes] of moves.size?streams:[]){
      if(!bytes.length || !/^[^/]+\/data$/.test(stream))continue;
      const section=stream.split("/")[0],layout=sections.get(section);
      // Cached DRC and ratsnest results are retained, like standalone copper edits.
      // The pad template links name pads by index, which a move does not change.
      if(section==="fromtos6"){
        for(const r of propBlocks(bytes,stream)){
          if(prop(r.raw,"PRIMITIVEINDEX",stream)!==undefined||prop(r.raw,"COMPONENT",stream)!==undefined)
            fail(stream,"A from-to record has an unsupported primitive reference.");
        }
        continue;
      }
      if(ancillary.has(section) || section==="padviacachelibrarylinkssection" || /^t.+viola(?:tion)?/.test(section))continue;
      if(section==="polygons6" || section==="embeddedboards6"){
        for(const r of propBlocks(bytes,stream)){
          const owned=prop(r.raw,"COMPONENT",stream);
          if(owned!==undefined && moves.has(Number(owned)))fail(moves.get(Number(owned)).label,"A footprint owns an unsupported "+section+" record. Move this placement in Altium, or export as KiCad / Save as Waffle project.");
        }
        continue;
      }
      if(section==="dimensions6"){
        const ownerCache=new Map();
        const ownerOf=(refSection,index)=>{
          let map=ownerCache.get(refSection);
          if(!map){
            map=new Map();ownerCache.set(refSection,map);
            const targetStream=streams.get(refSection+"/data"), targetLayout=sections.get(refSection);
            if(targetStream && targetLayout){
              const tdv=new DataView(targetStream.buffer,targetStream.byteOffset,targetStream.byteLength);
              let n=0;for(const {geom} of primitiveFrames(targetStream,targetLayout[0],refSection+"/data")){if(geom.size>=9)map.set(n,tdv.getUint16(geom.start+7,true));n++;}
            }
          }
          return map.get(index);
        };
        for(const {raw,refs} of dimensionRecords(bytes,stream)){
          const comp=prop(raw,"COMPONENT",stream);
          if(comp!==undefined && moves.has(Number(comp)))fail(moves.get(Number(comp)).label,"A dimension references this footprint. Move this placement in Altium, or export as KiCad / Save as Waffle project.");
          for(const ref of refs){
            const owner=ownerOf(ref.section,ref.index);
            if(owner!==undefined && moves.has(owner))fail(moves.get(owner).label,"A dimension references a primitive of this footprint. Move this placement in Altium, or export as KiCad / Save as Waffle project.");
          }
        }
        continue;
      }
      if(!layout)fail(stream,"This PCB section has no known placement ownership layout. Move the part in Altium, or export as KiCad / Save as Waffle project.");
      const [type,sizes,coordinateOffsets]=layout,contour=type===11||type===12,extended=section.startsWith("shapebased");
      const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      let written=null,output=null,entry=0;const rebuilt=new Map();
      for(const {at,end,geom,padDetails} of primitiveFrames(bytes,type,stream)){
        const key=stream+"#"+entry++;
        if(geom.size<9)fail(stream,"Missing footprint owner in primitive record.");
        const owner=data.getUint16(geom.start+7,true),move=moves.get(owner);if(!move)continue;
        if(contour?geom.size<22||!["regions6","shapebasedregions6","componentbodies6","shapebasedcomponentbodies6"].includes(section):!coordinateOffsets.length || !sizes.includes(geom.size))
          fail(move.label,"The footprint owns an unsupported "+key+" record. Move this placement in Altium, or export as KiCad / Save as Waffle project.");
        if(data.getUint16(geom.start+5,true)!==NONE)fail(move.label,"Polygon-owned footprint geometry ("+key+") cannot be translated. Undo moving this footprint, or export as KiCad / Save as Waffle project.");
        if(!written){written=new Uint8Array(bytes);output=new DataView(written.buffer);}
        const oldLayer=bytes[geom.start],newLayer=flipLayerByte(oldLayer,move,key);
        if(newLayer!==oldLayer)written[geom.start]=newLayer;
        if(contour){
          const propEnd=geom.start+22+data.getUint32(geom.start+18,true);
          if(propEnd>geom.end)fail(key,"Truncated record properties.");
          moveContour(output,geom,propEnd,extended,move,key);
          const raw=rawString(bytes.subarray(geom.start+22,propEnd));
          const props=type===12?moveBodyProps(raw,move,oldLayer,newLayer,key):flipRegionProps(raw,oldLayer,newLayer,key);
          if(props!==raw)rebuilt.set(at,{end,record:rebuildContourRecord(type,bytes,written,at,end,geom,propEnd,raw,props,key)});
        }else{
          flipV7(output,geom,V7_OFFSET[type],oldLayer,newLayer,key);
          const offsets=type===5 && geom.size>=252 && bytes[geom.start+240] ? [...coordinateOffsets,244] : coordinateOffsets;
          if(type===6&&(move.hasTurn||move.flip)){
            // A fill is a rectangle between two corners, turned about its centre (at 29): turn the centre and the angle.
            // For quarter turns with opposite-parity tick extents, swap half-extents so corners stay exact integers.
            // For arbitrary turns, preserve exact integer width/height around the rounded new centre.
            const g=geom.start,x1=data.getInt32(g+13,true),y1=data.getInt32(g+17,true),x2=data.getInt32(g+21,true),y2=data.getInt32(g+25,true);
            const c=[(x1+x2)/2,(y1+y2)/2],h=[(x2-x1)/2,(y2-y1)/2];
            const [cx,cy]=move.point(c[0],c[1]);
            if(move.quarter){
              const swap=(move.q&1)&&(!Number.isInteger(cx-h[0])||!Number.isInteger(cy-h[1]));
              const [hx,hy]=swap?[Math.abs(h[1]),Math.abs(h[0])]:h;
              for(const [at,v] of [[13,cx-hx],[17,cy-hy],[21,cx+hx],[25,cy+hy]])output.setInt32(g+at,inRange(v,key),true);
              if(swap){if(move.flip)output.setFloat64(g+29,((-data.getFloat64(g+29,true))%360+360)%360,true);}
              else turnAt(output,g+29,move);
            }else{
              const w=x2-x1,ht=y2-y1,nx1=Math.round(cx-w/2),ny1=Math.round(cy-ht/2);
              for(const [at,v] of [[13,nx1],[17,ny1],[21,nx1+w],[25,ny1+ht]])output.setInt32(g+at,inRange(v,key),true);
              turnAt(output,g+29,move);
            }
          }else for(const offset of offsets)moveInts(output,geom.start+offset,move,key);
          if(move.flip&&(type===2||type===3)){
            // Tenting (bits 5 and 6) and test points (bit 7, and bit 0 of the next byte) are set for each side.
            const g=geom.start,a=written[g+1],b=written[g+2];
            written[g+1]=a&0x1f|(a&0x20)<<1|(a&0x40)>>1|(b&1)<<7;
            written[g+2]=b&0xfe|a>>7;
          }
          if(move.flip&&type===2){
            if(geom.size>=125&&written[geom.start+120]===1)swapBytes(written,geom.start+90,geom.start+121,4);
            if(written[geom.start+62]>1)fail(key,"Flipping a pad with a full per-layer pad stack requires editing in Altium.");
            if(written[geom.start+62]===1){
              swapBytes(written,geom.start+21,geom.start+37,8);
              swapBytes(written,geom.start+49,geom.start+51,1);
              if(padDetails?.size>=596){
                swapBytes(written,padDetails.start+532,padDetails.start+532+31,1);
                swapBytes(written,padDetails.start+564,padDetails.start+564+31,1);
              }else if(padDetails&&padDetails.size>532)fail(key,"This pad uses an unfamiliar extended pad stack.");
            }
            if(padDetails?.size>=531){
              // The mirrored pad is turned the other way: X reverses in its own axes, and top and bottom change places.
              const x=k=>padDetails.start+275+4*k,y=k=>x(k+32),of=k=>[output.getInt32(x(k),true),output.getInt32(y(k),true)];
              const lands=Array.from({length:32},(_,k)=>of(k));
              if(lands.some(q=>q[0]||q[1])){
                if([1,2].includes(written[padDetails.start+262]))fail(key,"Flipping a pad with per-layer hole offsets requires editing in Altium.");
                if(lands.slice(2,31).some(q=>!same(q,lands[1])))fail(key,"Flipping a pad with a full per-layer pad stack requires editing in Altium.");
                [lands[0],lands[31]]=[lands[31],lands[0]];
                lands.forEach((q,k)=>{output.setInt32(x(k),-q[0],true);output.setInt32(y(k),q[1],true);});
              }
            }
            if(padDetails&&padDetails.size>=275&&(written[padDetails.start+262]===1||written[padDetails.start+262]===2)){
              const holeRot=output.getFloat64(padDetails.start+267,true);
              const sizeY=output.getInt32(geom.start+45,true),sizeX=output.getInt32(padDetails.start+263,true);
              const nextRot=written[padDetails.start+262]===2&&sizeY>sizeX?180-holeRot:(holeRot?-holeRot:0);
              output.setFloat64(padDetails.start+267,nextRot,true);
            }
          }
          // A footprint via keeps its layer span and stack when the footprint flips: only a plain through via may.
          if(move.flip&&type===3&&(new Set([written[geom.start+29],written[geom.start+30]]).size!==2||![1,32].includes(written[geom.start+29])||![1,32].includes(written[geom.start+30])||written[geom.start+74]))
            fail(key,"Flipping a footprint with a blind, buried or per-layer via requires editing in Altium.");
          if(move.flip&&type===5){
            const role=written[geom.start+40]||written[geom.start+41];
            if(role||newLayer!==oldLayer||written[geom.start+35])written[geom.start+35]^=1;
            else if(geom.size>=252&&written[geom.start+240])fail(key,"Flipping a footprint with justified text on a non-paired layer requires editing in Altium.");
          }
          // The angles each kind keeps: a pad's at 52, a text's at 27, an arc's start and end at 25 and 33.
          if(type===1)turnArc(output,geom.start+25,geom.start+33,move);
          for(const at of {2:[52],5:[27]}[type]||[])turnAt(output,geom.start+at,move);
        }
        records.push(key);
      }
      if(rebuilt.size){
        const pieces=[];let pos=0;
        for(const [at,{end,record}] of [...rebuilt].sort((a,b)=>a[0]-b[0])){pieces.push(written.subarray(pos,at),record);pos=end;}
        pieces.push(written.subarray(pos));
        const joined=new Uint8Array(pieces.reduce((n,p)=>n+p.length,0));let k=0;for(const p of pieces){joined.set(p,k);k+=p.length;}
        written=joined;
      }
      if(written)replacements.set(stream,written);
    }
    replacements.set(path,writeProps(source,components));
    return {replacements,records,changes};
  }
  // ------------------------------------------------------------------ the pour fill
  // Altium stores a polygon's fill as one region per island, twice: in Regions6 its contours are counted
  // pairs of doubles; in ShapeBasedRegions6 the outer contour is n+1 straight 37-byte edges at the
  // nearest integer tick, ties to even as Delphi rounds (the last repeats the first) and the holes are the same doubles. Both records
  // share one header and one property record. A refilled polygon's islands are the pour engine's
  // (WafflePolygonPour.outputCopper, passed in context.fill), written over its first stored island's
  // header and properties with only the hole count and SUBPOLYINDEX changed.
  function fillContours(rings){
    let size=0;for(const r of rings)size+=4+16*r.length;
    const out=new Uint8Array(size),v=new DataView(out.buffer);let c=0;
    for(const r of rings){v.setUint32(c,r.length,true);c+=4;for(const [x,y] of r){v.setFloat64(c,x,true);v.setFloat64(c+8,y,true);c+=16;}}
    return out;
  }
  function shapeEdges(ring,key){
    const out=new Uint8Array(4+37*(ring.length+1)),v=new DataView(out.buffer);
    v.setUint32(0,ring.length,true);
    for(let i=0;i<=ring.length;i++){
      const [x,y]=ring[i%ring.length],X=R.roundEven(x),Y=R.roundEven(y);
      if(!Number.isSafeInteger(X)||!Number.isSafeInteger(Y)||X< -2147483648||X>2147483647||Y< -2147483648||Y>2147483647)fail(key,"A filled island is outside the representable PCB range.");
      v.setInt32(4+37*i+1,X,true);v.setInt32(4+37*i+5,Y,true);
    }
    return out;
  }
  function fillRecord(header,props,rings,extended,key){
    if(rings.length<1||rings.length>0x10000||rings.some(r=>r.length<3))fail(key,"A filled island has no usable contour.");
    const contour=extended?[shapeEdges(rings[0],key),fillContours(rings.slice(1))]:[fillContours(rings)];
    const size=22+props.length+contour.reduce((n,c)=>n+c.length,0);
    if(size>0xffffff)fail(key,"A filled island is too large for one region record.");
    const out=new Uint8Array(5+size),v=new DataView(out.buffer);
    out[0]=11;v.setUint32(1,size,true);out.set(header,5);
    v.setUint16(5+14,rings.length-1,true);v.setUint32(5+18,props.length,true);
    for(let i=0;i<props.length;i++)out[5+22+i]=props.charCodeAt(i);
    let c=5+22+props.length;for(const part of contour){out.set(part,c);c+=part.length;}
    return out;
  }
  function flatRings(bytes,geom,key){
    const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),rings=[];
    let c=geom.start+22+v.getUint32(geom.start+18,true);
    for(let r=0;r<=v.getUint16(geom.start+14,true);r++){
      if(c+4>geom.end)fail(key,"Truncated stored fill contour.");
      const n=v.getUint32(c,true),ring=[];c+=4;
      if(c+16*n>geom.end)fail(key,"Truncated stored fill contour.");
      for(let i=0;i<n;i++,c+=16)ring.push([v.getFloat64(c,true),v.getFloat64(c+8,true)]);
      rings.push(ring);
    }
    if(c!==geom.end)fail(key,"Unrecognised stored fill contour.");
    return rings;
  }
  function pourFill(streams,context){
    const fill=context.fill||[],replacements=new Map(),records=[],changes=[],renamed=new Map();
    if(!fill.length)return {replacements,records,changes,renamed};
    const paths=["regions6/data","shapebasedregions6/data"],sourceOf=path=>streams.get(path);
    const frames2=paths.map(path=>primitiveFrames(sourceOf(path)||new Uint8Array(0),11,path));
    const byPolygon=new Map(fill.map(f=>[f.index,f]));
    // Each refilled polygon's stored islands, at the same indexes in both streams.
    const ownerOf=(path,row)=>{
      const b=sourceOf(path),v=new DataView(b.buffer,b.byteOffset,b.byteLength);
      return {poly:v.getUint16(row.geom.start+5,true),owner:v.getUint16(row.geom.start+7,true),keep:b[row.geom.start+2]&2};
    };
    const owned=frames2.map((rows,k)=>rows.map(row=>{const o=ownerOf(paths[k],row);return o.owner===NONE&&!o.keep&&byPolygon.has(o.poly)?o.poly:null;}));
    if(owned[0].length!==owned[1].length||owned[0].some((p,i)=>p!==owned[1][i]))
      fail("regions6/data","The two stored copies of the pour fill are not in step, so the fill cannot be rewritten exactly.");
    for(const f of fill)if(!owned[0].includes(f.index))fail("polygons6/data#"+f.index,"The polygon has no stored fill to take its region header from.");
    // The encoder must reproduce every stored island it replaces, in both streams, from the flat record alone.
    frames2[0].forEach((row,i)=>{
      if(owned[0][i]==null)return;
      const flat=sourceOf(paths[0]),shape=sourceOf(paths[1]),twin=frames2[1][i],key=paths[0]+"#"+i;
      const header=flat.slice(row.geom.start,row.geom.start+22),v=new DataView(flat.buffer,flat.byteOffset);
      const raw=rawString(flat.subarray(row.geom.start+22,row.geom.start+22+v.getUint32(row.geom.start+18,true))),rings=flatRings(flat,row.geom,key);
      const same=(a,b)=>a.length===b.length&&a.every((x,k)=>x===b[k]);
      if(!same(fillRecord(header,raw,rings,false,key),flat.subarray(row.at,row.end))||!same(fillRecord(header,raw,rings,true,key),shape.subarray(twin.at,twin.end)))
        fail(key,"The stored fill does not follow the region layout this writer encodes, so it cannot be rewritten exactly.");
    });
    paths.forEach((path,k)=>{
      const source=sourceOf(path),rows=frames2[k],pieces=[],map=new Map(),done=new Set();
      rows.forEach((row,i)=>{
        const poly=owned[k][i];
        if(poly==null){map.set(i,pieces.length);pieces.push(source.subarray(row.at,row.end));return;}
        if(done.has(poly))return;
        done.add(poly);
        const f=byPolygon.get(poly),header=source.slice(row.geom.start,row.geom.start+22);
        const propsEnd=row.geom.start+22+new DataView(source.buffer,source.byteOffset).getUint32(row.geom.start+18,true);
        const raw=rawString(source.subarray(row.geom.start+22,propsEnd));
        f.regions.forEach((rings,n)=>{
          const key=path+"#"+pieces.length;
          pieces.push(fillRecord(header,setProp(raw,"SUBPOLYINDEX",String(n),key),rings,k===1,key));
          records.push(key);
        });
      });
      for(const [from,to] of map)if(from!==to)renamed.set(path+"#"+from,path+"#"+to);
      const joined=new Uint8Array(pieces.reduce((n,p)=>n+p.length,0));let c=0;for(const p of pieces){joined.set(p,c);c+=p.length;}
      replacements.set(path,joined);
      setHeaderCount(streams,replacements,path.replace(/\/data$/,""),rows.length,pieces.length);
      const gone=new Set(rows.map((_,i)=>i).filter(i=>!map.has(i)));
      if(gone.size){
        if(k===0)checkIndexStreams(streams,"regions",["regions6","shapebasedregions6"]);
        renumber(streams,replacements,k===0?"regions6":"shapebasedregions6",map,gone);
      }
    });
    for(const f of fill){
      const poly=(context.afterDoc||context.beforeDoc)?.items?.find(i=>i.id===f.polygon||i.sourceRecord==="polygons6/data#"+f.index);
      changes.push({record:"polygons6/data#"+f.index,object:poly?describeItem(poly):"Copper polygon",field:"fill",before:"stored",after:f.regions.length+(f.regions.length===1?" island":" islands")});
    }
    return {replacements,records,changes,renamed};
  }

  // ------------------------------------------------------------------ added and removed routing
  // A new track, arc or via is a copy of a free source record whose every other modelled field equals
  // the new object's, with its own points, width, net, size and lock written by the edit code above, so
  // no byte comes from anywhere but the source. It is appended to its stream; a removed record leaves it,
  // and the records after it, and every index that names them, move down by one.
  const routed={track:"tracks6",via:"vias6",arc:"arcs6"};
  const routeFields={tracks6:["points","width","net","locked"],arcs6:["arc","points","width","net","locked"],vias6:["x","y","diameter","drill","net","locked","tent","maskExpansion"]};
  // What references a primitive by its index in a stream, by stream: Altium's object name and record fields.
  const objectNames={components6:"Component",tracks6:"Track",arcs6:"Arc",vias6:"Via",regions6:"Region",pads6:"Pad",texts6:"Text",fills6:"Fill",componentbodies6:"ComponentBody"};
  const guidCodes={tracks6:0x1004,arcs6:0x0d01,vias6:0x0f03,regions6:0x1359,shapebasedregions6:0x1459,
    components6:0x0309,pads6:0x0e02,texts6:0x1105,fills6:0x1206,componentbodies6:0x155a,shapebasedcomponentbodies6:0x165a};
  // Non-empty streams that name no track, arc or via by index (classes and rules name nets and classes).
  const indexFree=new Set(("board6|nets6|components6|polygons6|rules6|classes6|signalclasses|differentialpairs6|pads6|texts6|texts|fills6|regions6|" +
    "shapebasedregions6|componentbodies6|shapebasedcomponentbodies6|boardregions|models|modelsnoembed|textures|fileversioninfo|unionnames|unionfeatures|smartunions|sharedunion|" +
    "advanced placer options6|design rule checker options6|pin swap options6|padvialibrary|padvialibrarycache|padvialibrarylinks|fromtos6|" +
    "primitiveparameters|uniqueidprimitiveinformation|widestrings6|embeddedfonts6|lettersgeometry|layerkindmapping|constraintmanager|tracks6|arcs6|vias6|" +
    "waivedviolations|extendedprimitiveinformation|primitiveguids").split("|"));
  const dimRefSections={1:"arcs6",2:"pads6",3:"vias6",4:"tracks6",5:"texts6",6:"fills6",11:"regions6",12:"componentbodies6"};
  function dimensionRecords(bytes,path){
    const dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength), out=[];
    for(let pos=0;pos<bytes.length;){
      if(pos+6>bytes.length)fail(path,"Truncated dimension subrecord.");
      const kind=dv.getUint16(pos,true),len=dv.getUint32(pos+2,true);
      if(pos+6+len>bytes.length)fail(path,"Truncated dimension subrecord.");
      const raw=rawString(bytes.subarray(pos+6,pos+6+len)), refs=[];
      const count=Number(prop(raw,"REFERENCES_COUNT",path)||0);
      for(let i=0;i<count;i++){
        const objId=Number(prop(raw,"REFERENCE"+i+"OBJECTID",path)??-1);
        const prim=Number(prop(raw,"REFERENCE"+i+"PRIM",path)??-1);
        // A board outline reference (object type 25) names no primitive index.
        if(objId>=0 && objId!==25 && prim>=0){
          const sec=dimRefSections[objId];
          if(!sec)fail(path,"Unsupported dimension reference object type ("+objId+").");
          refs.push({slot:i,section:sec,index:prim});
        }
      }
      out.push({pos,len,kind,raw,refs});
      pos+=6+len;
    }
    return out;
  }
  // The stream a new object belongs in: a via, an arc (copper or not), or a straight copper or drawn track.
  function checkIndexStreams(streams,what,sections){
    const streamKey=k=>k.split("/")[0];
    for(const [stream,bytes] of streams){
      if(!/\/data$/.test(stream)||!bytes.length)continue;
      if(stream==="dimensions6/data"){
        for(const {refs} of dimensionRecords(bytes,stream))if(refs.some(r=>sections.includes(r.section)))
          fail(stream,"This dimension references a primitive by index, so "+what+" cannot be renumbered here. Undo the removal, or remove the object in Altium.");
        continue;
      }
      if(stream==="fromtos6/data"){
        for(const r of propBlocks(bytes,stream))if(prop(r.raw,"PRIMITIVEINDEX",stream)!==undefined||prop(r.raw,"COMPONENT",stream)!==undefined)
          fail(stream,"This stream may name primitives by their index, so "+what+" cannot be renumbered here. Undo the removal, or remove the object in Altium.");
        continue;
      }
      if(stream==="customshapes/data"){
        if(sections.includes("pads6"))fail(stream,"This stream may name pads by their index, so "+what+" cannot be renumbered here. Undo the removal, or remove the object in Altium.");
        continue;
      }
      if(stream==="padviacachelibrarylinkssection/data"){
        if(sections.includes("pads6")||sections.includes("vias6"))fail(stream,"This stream may name pads or vias by their index, so "+what+" cannot be renumbered here. Undo the removal, or remove the object in Altium.");
        continue;
      }
      if(!indexFree.has(streamKey(stream))&&!ancillary.has(streamKey(stream))&&!/^t.+viola(?:tion)?/.test(streamKey(stream)))
        fail(stream,"This stream may name primitives by their index, so "+what+" cannot be renumbered here. Undo the removal, or remove the object in Altium.");
    }
  }
  function canWritePolygonFills(streams){
    try{checkIndexStreams(streams,"regions",["regions6","shapebasedregions6"]);return null;}
    catch(error){/* silent: probe (checks whether region renumbering is permitted) */ return error.message;}
  }
  const kindOf=item=>item.kind==="via"?"vias6":item.arc?.kind==="arc"&&(item.kind==="track"||item.kind==="graphic")?"arcs6":
    item.kind==="track"||item.kind==="graphic"&&!item.closed&&!item.fill&&item.points?.length===2?"tracks6":null;
  function routing(streams,context,original=streams){
    const additions=(context.additions||[]).filter(i=>i.kind!=="part"),removals=(context.removals||[]).filter(i=>i.kind!=="part");
    const replacements=new Map(),records=[],changes=[],appended=new Map(),renamed=new Map();
    if(!additions.length&&!removals.length)return {replacements,records,changes,appended,renamed};
    const removed=new Map(),added=new Map();
    for(const item of removals){
      const m=/^((tracks6|vias6|arcs6)\/data)#(0|[1-9]\d*)$/.exec(item.sourceRecord||"");
      if(!m||kindOf(item)!==m[2]||item.sourcePour!=null)
        fail(describeItem(item),"Source objects have been added or removed without a matching record. Removed objects cannot be written to this native format. Undo the removal, or export as KiCad / Save as Waffle project.");
      if(!removed.has(m[2]))removed.set(m[2],new Set());
      removed.get(m[2]).add(Number(m[3]));
    }
    for(const item of additions){
      const section=kindOf(item),label=describeItem(item);
      if(!section)fail(label,"The document contains a new or unlinked "+item.kind+". Added objects require KiCad or Waffle export.");
      if(item.unionId)fail(label,"Adding a source object to a union requires editing in Altium. Remove it from the union, or export as KiCad / Save as Waffle project.");
      if(!context.afterDoc?.sourceLockVersion&&item.locked===true)fail(label,"Locking a source object requires editing in Altium. Unlock it, or export as KiCad / Save as Waffle project.");
      if(!added.has(section))added.set(section,[]);
      added.get(section).push(item);
    }
    // An added record goes to the end, so no index changes.
    if(removals.length)checkIndexStreams(streams,"tracks, arcs and vias",[...removed.keys()]);
    if(context.afterDoc?.sourceDrillDrawing&&(added.has("vias6")||removed.has("vias6"))){
      const firstVia=added.get("vias6")?.[0]||removals.find(i=>kindOf(i)==="vias6");
      fail(describeItem(firstVia),"The board's drill drawing lists its vias by index. Add or remove vias in Altium, or export as KiCad / Save as Waffle project.");
    }
    const guids=streams.get("primitiveguids/data");
    const before=context.beforeDoc?.items||[];
    for(const section of new Set([...removed.keys(),...added.keys()])){
      const path=section+"/data",type={tracks6:4,arcs6:1,vias6:3}[section],source=streams.get(path)||new Uint8Array(0);
      const rows=primitiveFrames(source,type,path),gone=removed.get(section)||new Set(),fresh=added.get(section)||[];
      if(fresh.length&&guids?.length)for(let p=0;p+24<=guids.length;p+=24)if(new DataView(guids.buffer,guids.byteOffset).getUint32(p,true)===guidCodes[section])
        fail(describeItem(fresh[0]),"This board gives every "+objectNames[section].toLowerCase()+" a primitive GUID. Add it in Altium, or export as KiCad / Save as Waffle project.");
      const unionAt={tracks6:36,arcs6:48}[section];
      for(const index of gone){
        const item=removals.find(i=>i.sourceRecord===path+"#"+index),label=item?describeItem(item):path+"#"+index;
        if(!rows[index])fail(label,"Source record is missing.");
        // A union lists its members (UnionNames, SmartUnions): a track's union word is at 36, an arc's at 48.
        const g=rows[index].geom,v=new DataView(source.buffer,source.byteOffset,source.byteLength);
        if(v.getUint16(g.start+7,true)!==NONE||v.getUint16(g.start+5,true)!==NONE)fail(label,"Owned or polygon-generated copper requires editing in Altium. Undo the removal, or export as KiCad / Save as Waffle project.");
        if(unionAt!=null&&g.size>=unionAt+4&&v.getUint32(g.start+unionAt,true)!==0)fail(label,"Removing a member of an Altium union requires editing in Altium. Undo the removal, or export as KiCad / Save as Waffle project.");
      }
      // Old index -> new index for the records that stay.
      const map=new Map();let next=0;
      rows.forEach((_,i)=>{if(!gone.has(i))map.set(i,next++);});
      for(const [from,to] of map)if(from!==to)renamed.set(path+"#"+from,path+"#"+to);
      const pieces=rows.filter((_,i)=>!gone.has(i)).map(r=>source.subarray(r.at,r.end));
      for(const index of [...gone].sort((a,b)=>a-b)){
        const item=removals.find(i=>i.sourceRecord===path+"#"+index);
        records.push(path+"#"+index);changes.push({record:path+"#"+index,object:item?describeItem(item):objectNames[section],field:"Removed "+(item?.kind||section),before:item?.points||[item?.x,item?.y],after:"—"});
      }
      const origBytes=fresh.length?original.get(path):null;
      const origRows=origBytes?.length?primitiveFrames(origBytes,type,path):[];
      const origView=origBytes?.length?new DataView(origBytes.buffer,origBytes.byteOffset,origBytes.byteLength):null;
      const freeRecord=s=>{
        const row=origRows[Number(s.sourceRecord.split("#")[1])],geom=row?.geom;
        if(!geom||!origView||!origBytes)return false;
        if(origView.getUint16(geom.start+7,true)!==NONE||origView.getUint16(geom.start+5,true)!==NONE||(origBytes[geom.start+1]&2)||origBytes[geom.start+2]&2)return false;
        if(unionAt!=null&&geom.size>=unionAt+4&&origView.getUint32(geom.start+unionAt,true)!==0)return false;
        if(!context.afterDoc?.sourceLockVersion&&WafflePCB.primitiveLocked(origBytes,geom.start))return false;
        return row;
      };
      for(const item of fresh){
        const fields=routeFields[section],copperRelayer=(section==="tracks6"||section==="arcs6")&&item.kind==="track";
        const skip=new Set(["id","sourceRecord",...fields,...(copperRelayer?["layer"]:[])]),label=describeItem(item);
        const norm=o=>{
          const out={};
          for(const [k,v] of Object.entries(o))if(!skip.has(k)&&v!==undefined)out[k]=v;
          if(section==="vias6"){out.layer??="Multi";out.fromLayer??="Top";out.toLayer??="Bottom";}
          return out;
        };
        const itemNorm=norm(item);
        const candidates=before.filter(s=>kindOf(s)===section&&s.sourceRecord?.startsWith(path+"#")&&s.sourcePour==null&&freeRecord(s));
        const matching=candidates.filter(s=>same(norm(s),itemNorm));
        const isPlainVia=s=>{const r=freeRecord(s);return !r||r.geom.size<=74||origBytes[r.geom.start+74]===0;};
        const template=section==="vias6"
          ? matching.find(s=>isPlainVia(s)&&same(s.tent,item.tent)&&same(s.maskExpansion,item.maskExpansion))
            ||matching.find(isPlainVia)||matching[0]
          : matching.find(s=>s.layer===item.layer)||matching[0];
        const peer=template||candidates[0];
        const unknown=peer?Object.keys(itemNorm).filter(k=>k!=="kind"&&!Object.hasOwn(norm(peer),k)):[];
        if(!template||unknown.length)fail(label,"No free source "+objectNames[section].toLowerCase()+" matches the new one's "+(unknown.length?unknown.join(", "):"layer and settings")+", so it cannot be written exactly. Undo this addition, or export as KiCad / Save as Waffle project.");
        // The template is read from the original file, before any edit of this save.
        const row=freeRecord(template);
        if(!row||!origBytes)fail(label,"The matching source record is missing.");
        // Write the new object's own fields over a lone copy of the template, through the edit code.
        const single=new Map(streams);single.set(path,origBytes.slice(row.at,row.end));
        const key=path+"#0",afterObj={...item,sourceRecord:key};
        if(section==="vias6"){afterObj.layer??="Multi";afterObj.fromLayer??="Top";afterObj.toLayer??="Bottom";}
        if(Object.hasOwn(template,"net")&&!Object.hasOwn(afterObj,"net"))afterObj.net="";
        const edit=standalone(single,[{before:{...template,sourceRecord:key},after:afterObj,label}],context.afterDoc?.sourceRecordVersion>0);
        const record=edit.replacements.get(path)||single.get(path),index=pieces.length;
        pieces.push(record);
        appended.set(item.id,path+"#"+index);records.push(path+"#"+index);
        changes.push({record:path+"#"+index,object:label,field:"Added "+item.kind,before:"—",after:item.points||[item.x,item?.y]});
      }
      const joined=new Uint8Array(pieces.reduce((n,p)=>n+p.length,0));let k=0;for(const p of pieces){joined.set(p,k);k+=p.length;}
      replacements.set(path,joined);
      setHeaderCount(streams,replacements,section,rows.length,pieces.length);
      if(gone.size)renumber(streams,replacements,section,map,gone);
    }
    return {replacements,records,changes,appended,renamed};
  }
  // Indexes into a stream that lost records: drop what named a removed record, renumber the rest.
  function setHeaderCount(streams,replacements,section,oldLen,newLen,create=false){
    const headerPath=section+"/header",header=replacements.get(headerPath)||streams.get(headerPath);
    if(header?.length===4){
      if(oldLen!==newLen){
        const out=new Uint8Array(header),v=new DataView(out.buffer);
        if(v.getUint32(0,true)!==oldLen)fail(headerPath,"The record count differs from the stream.");
        v.setUint32(0,newLen,true);replacements.set(headerPath,out);
      }
    }else if(create&&!header&&oldLen===0&&newLen>0){
      replacements.set(headerPath,R.u32Bytes(newLen));
    }
  }
  function renumberWideStrings(streams,replacements,rows,source,gone,map){
    const wsPath="widestrings6/data",wsBytes=replacements.get(wsPath)||streams.get(wsPath);
    if(!wsBytes?.length)return;
    const entries=R.wideStringRows(wsBytes);
    if(!entries)fail(wsPath,"Unfamiliar WideStrings6 record framing.");
    const sv=new DataView(source.buffer,source.byteOffset,source.byteLength);
    const used=new Set(),keepWs=new Map();
    for(let i=0;i<rows.length;i++){
      const g=rows[i].geom;
      if(g.size<119)fail("texts6/data#"+i,"Truncated Texts6 WideString reference.");
      const wsIdx=sv.getUint32(g.start+115,true);
      if(wsIdx>=entries.length||used.has(wsIdx))fail(wsPath,"WideStrings6 entry mapping is not one-to-one with Texts6.");
      used.add(wsIdx);
      if(!gone.has(i))keepWs.set(i,wsIdx);
    }
    if(used.size!==entries.length)fail(wsPath,"WideStrings6 contains entries referenced outside Texts6, so footprint texts cannot be removed here.");
    const keptTexts=[...keepWs.keys()].sort((a,b)=>a-b);
    const outTexts=new Uint8Array(replacements.get("texts6/data")),tv=new DataView(outTexts.buffer);
    const pieces=[];let total=0;
    keptTexts.forEach((oldTextIdx,newWsIdx)=>{
      const {pos,size,length}=entries[keepWs.get(oldTextIdx)];
      pieces.push({newWsIdx,size,raw:wsBytes.subarray(pos,pos+length)});total+=8+length;
    });
    const outFrames=primitiveFrames(outTexts,5,"texts6/data");
    if(outFrames.length!==keptTexts.length)fail("texts6/data","Texts6 count mismatch during WideStrings6 renumbering.");
    outFrames.forEach((f,i)=>tv.setUint32(f.geom.start+115,i,true));
    replacements.set("texts6/data",outTexts);
    const outWs=new Uint8Array(total),wv=new DataView(outWs.buffer);let pos=0;
    for(const {newWsIdx,size,raw} of pieces){
      wv.setUint32(pos,newWsIdx,true);wv.setUint32(pos+4,size,true);pos+=8;
      outWs.set(raw,pos);pos+=raw.length;
    }
    replacements.set(wsPath,outWs);
    setHeaderCount(streams,replacements,"widestrings6",entries.length,pieces.length);
  }
  function renumberLetters(streams,replacements,gone,map){
    const path="lettersgeometry/data",bytes=replacements.get(path)||streams.get(path);
    if(!bytes?.length)return;
    const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),chunks=[];
    let pos=0,touched=false;
    const u32=()=>{if(pos+4>bytes.length)fail(path,"Truncated LettersGeometry table.");const n=v.getUint32(pos,true);pos+=4;return n;};
    while(pos<bytes.length){
      const start=pos,count=u32();
      if(count>65536)fail(path,"Invalid LettersGeometry size.");
      for(let j=0;j<count;j++){
        if(pos+22>bytes.length)fail(path,"Truncated LettersGeometry glyph.");
        const len=v.getUint32(pos+14,true);pos+=22+len;
        if(pos>bytes.length)fail(path,"Truncated LettersGeometry glyph payload.");
      }
      const glyphs=bytes.subarray(start,pos),n=u32();
      if(n>(bytes.length-pos)/4)fail(path,"Truncated LettersGeometry owners.");
      const kept=[];
      for(let i=0;i<n;i++){
        const owner=u32();
        if(gone.has(owner)){touched=true;continue;}
        if(!map.has(owner))fail(path,"LettersGeometry references an unknown text index.");
        const mapped=map.get(owner);if(mapped!==owner)touched=true;
        kept.push(mapped);
      }
      const tail=new Uint8Array(4+kept.length*4),tv=new DataView(tail.buffer);
      tv.setUint32(0,kept.length,true);kept.forEach((o,i)=>tv.setUint32(4+i*4,o,true));
      chunks.push(glyphs,tail);
    }
    if(touched){
      const out=new Uint8Array(chunks.reduce((n,c)=>n+c.length,0));let c=0;
      for(const p of chunks){out.set(p,c);c+=p.length;}
      replacements.set(path,out);
    }
  }
  function renumberDrillManager(streams,replacements,padGone,padMap,viaGone,viaMap){
    const path="drillmanager/data",bytes=replacements.get(path)||streams.get(path);
    if(!bytes?.length)return;
    const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let pos=0;
    const u32=()=>{if(pos+4>bytes.length)fail(path,"Truncated DrillManager.");const n=v.getUint32(pos,true);pos+=4;return n;};
    if(u32()!==0xffffffff)fail(path,"Unfamiliar DrillManager header.");
    const count=u32(),chunks=[bytes.subarray(0,8)];let touched=false;
    for(let i=0;i<count;i++){
      const rowLen=u32();if(!rowLen||pos+rowLen>bytes.length)fail(path,"Invalid DrillManager row.");
      const rowHead=bytes.subarray(pos-4,pos+rowLen);pos+=rowLen;chunks.push(rowHead);
      for(const [gone,map] of [[padGone,padMap],[viaGone,viaMap]]){
        const n=u32();if(n>(bytes.length-pos)/4)fail(path,"Truncated DrillManager index list.");
        const kept=[];
        for(let j=0;j<n;j++){
          const idx=u32();
          if(gone?.has(idx)){touched=true;continue;}
          const mapped=map?map.get(idx):idx;
          if(mapped===undefined)fail(path,"DrillManager index out of range.");
          if(mapped!==idx)touched=true;
          kept.push(mapped);
        }
        const buf=new Uint8Array(4+kept.length*4),bv=new DataView(buf.buffer);
        bv.setUint32(0,kept.length,true);kept.forEach((x,k)=>bv.setUint32(4+k*4,x,true));
        chunks.push(buf);
      }
    }
    if(pos+4!==bytes.length||u32()!==0)fail(path,"Unexpected DrillManager trailer.");
    chunks.push(bytes.subarray(bytes.length-4));
    if(touched){
      const out=new Uint8Array(chunks.reduce((n,c)=>n+c.length,0));let c=0;
      for(const p of chunks){out.set(p,c);c+=p.length;}
      replacements.set(path,out);
    }
  }
  function renumber(streams,replacements,section,map,gone){
    const name=objectNames[section],current=path=>replacements.get(path)||streams.get(path);
    /** @type {[string, [string, string][]][]} */
    const named=[["extendedprimitiveinformation/data",[["PRIMITIVEOBJECTID","PRIMITIVEINDEX"]]],
      ["uniqueidprimitiveinformation/data",[["PRIMITIVEOBJECTID","PRIMITIVEINDEX"]]],
      ["padvialibrarylinks/data",[["PRIMITIVEOBJECTID","PRIMITIVEINDEX"]]],
      ["waivedviolations/data",[["PRIM1KIND","PRIM1INDEX"],["PRIM2KIND","PRIM2INDEX"]]],
      ["sharedunion/data",[["OBJECTID","PRIMITIVEINDEX"]]]];
    if(name)for(const [path,fields] of named){
      const bytes=current(path);
      if(!bytes?.length)continue;
      const rows=propBlocks(bytes,path),keep=[];let touched=false;
      for(const r of rows){
        let raw=r.raw,drop=false;
        for(const [kind,index] of fields){
          if(String(prop(raw,kind,path)||"").toLowerCase()!==name.toLowerCase())continue;
          const n=Number(prop(raw,index,path));
          if(!Number.isInteger(n)||(!gone.has(n)&&!map.has(n)))fail(path,"An index into "+section+" is unreadable.");
          if(gone.has(n)){drop=true;break;}
          if(map.get(n)!==n)raw=setProp(raw,index,String(map.get(n)),path);
        }
        if(drop){touched=true;continue;}
        if(raw!==r.raw){r.output=raw;touched=true;}
        keep.push(r);
      }
      if(touched){
        replacements.set(path,writeProps(bytes,keep));
        setHeaderCount(streams,replacements,path.replace(/\/data$/,""),rows.length,keep.length);
      }
    }
    const guids=current("primitiveguids/data");
    if(guids?.length&&guidCodes[section]){
      if(guids.length%24)fail("primitiveguids/data","Unfamiliar primitive GUID table.");
      const out=[],v=new DataView(guids.buffer,guids.byteOffset,guids.byteLength);let touched=false;
      for(let p=0;p<guids.length;p+=24){
        if(v.getUint32(p,true)!==guidCodes[section]){out.push(guids.slice(p,p+24));continue;}
        const n=v.getUint32(p+4,true);
        if(gone.has(n)){touched=true;continue;}
        if(!map.has(n))fail("primitiveguids/data","An index into "+section+" is out of range.");
        const row=new Uint8Array(guids.subarray(p,p+24));
        if(map.get(n)!==n){new DataView(row.buffer).setUint32(4,map.get(n),true);touched=true;}
        out.push(row);
      }
      if(touched){
        const joined=new Uint8Array(out.length*24);out.forEach((r,i)=>joined.set(r,i*24));replacements.set("primitiveguids/data",joined);
        setHeaderCount(streams,replacements,"primitiveguids",guids.length/24,out.length);
      }
    }
  }
  // ------------------------------------------------------------------ union membership edits
  // Components6, Polygons6, Regions6/ShapeBasedRegions6 (UNIONINDEX), Tracks6 (u32 at 36) and
  // Arcs6 (u32 at 48), plus UnionNames/Data ([u32 count] + [u32 id, u32 len, UTF-16LE \0\0]).
  const unionSections=new Set(["components6","polygons6","regions6","shapebasedregions6","tracks6","arcs6"]);
  function parseUnionNames(bytes){
    if(!bytes?.length)return [];
    if(bytes.length<4)fail("unionnames/data","Truncated UnionNames stream.");
    const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),count=v.getUint32(0,true),out=[];
    let pos=4;
    for(let i=0;i<count;i++){
      if(pos+8>bytes.length)fail("unionnames/data","Truncated UnionNames entry.");
      const id=v.getUint32(pos,true),len=v.getUint32(pos+4,true);pos+=8;
      if(pos+len>bytes.length||(len&1))fail("unionnames/data","Invalid UnionNames string length.");
      out.push({id,raw:bytes.slice(pos,pos+len)});pos+=len;
    }
    if(pos!==bytes.length)fail("unionnames/data","Unexpected trailing bytes in UnionNames.");
    return out;
  }
  function writeUnionNames(entries){
    const out=new Uint8Array(4+entries.reduce((n,e)=>n+8+e.raw.length,0)),v=new DataView(out.buffer);
    v.setUint32(0,entries.length,true);let pos=4;
    for(const e of entries){v.setUint32(pos,e.id,true);v.setUint32(pos+4,e.raw.length,true);pos+=8;out.set(e.raw,pos);pos+=e.raw.length;}
    return out;
  }
  function smartUnionIds(streams){
    const bytes=streams.get("smartunions/data"),ids=new Set();
    if(!bytes?.length)return ids;
    for(const r of propBlocks(bytes,"smartunions/data")){
      // Real Altium SmartUnions/Data records can embed sub-object blocks that repeat UNIONINDEX/FUNIONINDEX.
      for(const m of r.raw.matchAll(/(?:^|\|)(?:UNIONINDEX|FUNIONINDEX)=([1-9]\d{0,9})(?=\||\0|$)/gi)){
        ids.add(Number(m[1]));
      }
    }
    return ids;
  }
  function unions(streams,edits,context){
    const unionEdits=edits.filter(e=>(e.before.unionId??null)!==(e.after?.unionId??null));
    if(!unionEdits.length)return {replacements:new Map(),records:[],changes:[],newUnions:new Map(),edits};
    const labels=new Map();
    for(const item of context.beforeDoc?.items||[])if(item?.sourceRecord)labels.set(item.sourceRecord,describeItem(item));
    for(const {before} of unionEdits)if(before?.sourceRecord)labels.set(before.sourceRecord,describeItem(before));
    const labelOf=key=>labels.get(key)||key;
    const refuse=(key,was,now)=>fail(labelOf(key),(was==null?"Adding a source object to a union":now==null?"Removing a source object from its union":"Moving a source object to another union")+" requires editing in Altium.");
    if(!context.afterDoc?.sourceUnionVersion){
      const e=unionEdits[0];refuse(e.before.sourceRecord,e.before.unionId??null,e.after?.unionId??null);
    }
    const smart=smartUnionIds(streams),entries=parseUnionNames(streams.get("unionnames/data"));
    let maxId=0;for(const s of smart)if(s>maxId)maxId=s;for(const e of entries)if(e.id>maxId)maxId=e.id;
    const groups=new Map(),propGroups=new Map(),replacements=new Map(),records=[],changes=[];
    const propGroup=path=>{
      if(!propGroups.has(path)){
        const src=streams.get(path);if(!src)fail(path,"Source stream is missing.");
        propGroups.set(path,{source:src,rows:propBlocks(src,path)});
      }
      return propGroups.get(path);
    };
    const binGroup=(path,type)=>{
      if(!groups.has(path)){
        const src=streams.get(path);if(!src)fail(path,"Source stream is missing.");
        const rows=primitiveFrames(src,type,path),bytes=new Uint8Array(src),data=new DataView(bytes.buffer);
        groups.set(path,{source:src,bytes,data,rows,touched:false,rebuilt:new Map()});
      }
      return groups.get(path);
    };
    const readUnion=(record,was,now)=>{
      const m=/^([^/]+\/data)#(0|[1-9]\d*)$/.exec(record||"");
      const sec=m?.[1]?.split("/")[0];
      if(!m||!unionSections.has(sec))refuse(record,was,now);
      const idx=Number(m[2]);
      if(sec==="components6"||sec==="polygons6"){
        const g=propGroup(m[1]),r=g.rows[idx];if(!r)fail(record,"Source record is missing.");
        return Number(prop(r.output??r.raw,"UNIONINDEX",record)||0);
      }
      if(sec==="tracks6"||sec==="arcs6"){
        const type=types[sec],off=sec==="tracks6"?36:48,g=binGroup(m[1],type),row=g.rows[idx];
        if(!row)fail(record,"Source record is missing.");
        if(row.geom.size<off+4)refuse(record,was,now);
        const pos=row.geom.start,d=g.data;
        if((g.bytes[pos+1]&2)||(sec==="tracks6"&&(g.bytes[pos+2]&2))||d.getUint16(pos+5,true)!==NONE||d.getUint16(pos+7,true)!==NONE||
            (sec==="arcs6"&&d.getUint16(pos+45,true)!==0))refuse(record,was,now);
        return d.getUint32(pos+off,true);
      }
      const g=binGroup(m[1],11),row=g.rows[idx];if(!row)fail(record,"Source record is missing.");
      const pos=row.geom.start,d=g.data,propEnd=pos+22+d.getUint32(pos+18,true);
      if(propEnd>row.geom.end)fail(record,"Truncated region properties.");
      if((g.bytes[pos+2]&2)||d.getUint16(pos+5,true)!==NONE||d.getUint16(pos+7,true)!==NONE)refuse(record,was,now);
      return Number(prop(rawString(g.bytes.subarray(pos+22,propEnd)),"UNIONINDEX",record)||0);
    };
    for(const path of ["components6/data","polygons6/data"]){
      const src=streams.get(path);if(!src?.length)continue;
      for(const r of propGroup(path).rows){const n=Number(prop(r.raw,"UNIONINDEX",path)||0);if(n>maxId)maxId=n;}
    }
    /** @type {[string,number,number][]} */
    const unionTargets=[["tracks6/data",4,36],["arcs6/data",1,48]];
    for(const [path,type,off] of unionTargets){
      const src=streams.get(path);if(!src?.length)continue;
      const g=binGroup(path,type);
      for(const r of g.rows)if(r.geom.size>=off+4){const n=g.data.getUint32(r.geom.start+off,true);if(n>maxId)maxId=n;}
    }
    for(const path of ["regions6/data","shapebasedregions6/data","componentbodies6/data","shapebasedcomponentbodies6/data"]){
      const src=streams.get(path);if(!src?.length)continue;
      const type=path.includes("component")?12:11;
      for(const r of primitiveFrames(src,type,path)){
        const d=new DataView(src.buffer,src.byteOffset,src.byteLength),pe=r.geom.start+22+d.getUint32(r.geom.start+18,true);
        if(pe<=r.geom.end){const n=Number(prop(rawString(src.subarray(r.geom.start+22,pe)),"UNIONINDEX",path)||0);if(n>maxId)maxId=n;}
      }
    }
    const beforeMap=new Map();
    for(const item of context.beforeDoc?.items||[]){
      if(!item.unionId||!item.sourceRecord)continue;
      const sec=item.sourceRecord.split("/")[0];
      if(!unionSections.has(sec))continue;
      const n=readUnion(item.sourceRecord,item.unionId,item.unionId);
      if(n<=0)continue;
      if(beforeMap.has(item.unionId)&&beforeMap.get(item.unionId)!==n)fail(item.sourceRecord,"Source union mapping is ambiguous.");
      beforeMap.set(item.unionId,n);
    }
    let twins;
    const newUnions=new Map(),setPropAt=(path,idx,val)=>{
      const g=propGroup(path),r=g.rows[idx];
      r.output=setOrAppendProp(r.output??r.raw,"UNIONINDEX",String(val),path+"#"+idx);
    };
    const setRegionUnion=(path,idx,val)=>{
      const g=binGroup(path,11),row=g.rows[idx],pos=row.geom.start,d=g.data,propEnd=pos+22+d.getUint32(pos+18,true);
      const raw=rawString(g.bytes.subarray(pos+22,propEnd)),next=setOrAppendProp(raw,"UNIONINDEX",String(val),path+"#"+idx);
      if(next!==raw)g.rebuilt.set(row.at,{end:row.end,record:rebuildContourRecord(11,g.bytes,g.bytes,row.at,row.end,row.geom,propEnd,raw,next,path+"#"+idx)});
    };
    for(const {before,after} of unionEdits){
      const key=before.sourceRecord,label=labelOf(key),was=before.unionId??null,now=after?.unionId??null;
      const oldN=readUnion(key,was,now);
      if(was!=null&&beforeMap.has(was)&&beforeMap.get(was)!==oldN)fail(label,"Source union differs from the source import.");
      if(oldN&&smart.has(oldN))fail(label,"Members of a SmartUnion require editing in Altium.");
      let nextN=0;
      if(now!=null){
        if(beforeMap.has(now))nextN=beforeMap.get(now);
        else if(newUnions.has(now))nextN=newUnions.get(now);
        else{nextN=++maxId;newUnions.set(now,nextN);}
        if(smart.has(nextN))fail(label,"Adding a source object to a SmartUnion requires editing in Altium.");
      }
      const [path,idxStr]=key.split("#"),sec=path.split("/")[0],idx=Number(idxStr);
      if(sec==="components6"||sec==="polygons6")setPropAt(path,idx,nextN);
      else if(sec==="tracks6"||sec==="arcs6"){
        const g=binGroup(path,types[sec]),off=sec==="tracks6"?36:48;
        g.data.setUint32(g.rows[idx].geom.start+off,nextN,true);g.touched=true;
      }else{
        twins??=WafflePCB.regionTwins(streams,context.afterDoc.sourceRecordVersion>0);
        const flat=sec==="regions6",pair=twins?.find(t=>(flat?t.flat:t.shape)===idx);
        if(!pair)fail(label,"The paired region records are ambiguous.");
        setRegionUnion(path,idx,nextN);
        const other=flat?pair.shape:pair.flat;
        if(other!=null)setRegionUnion(flat?"shapebasedregions6/data":"regions6/data",other,nextN);
      }
      records.push(key);changes.push({record:key,object:label,field:"unionId",before:before.unionId,after:after.unionId});
    }
    for(const [path,g] of propGroups)if(g.rows.some(r=>r.output!==undefined))replacements.set(path,writeProps(g.source,g.rows));
    for(const [path,g] of groups){
      if(!g.touched&&!g.rebuilt.size)continue;
      let out=g.bytes;
      if(g.rebuilt.size){
        const pieces=[];let pos=0;
        for(const [at,{end,record}] of [...g.rebuilt].sort((a,b)=>a[0]-b[0])){pieces.push(out.subarray(pos,at),record);pos=end;}
        pieces.push(out.subarray(pos));
        const joined=new Uint8Array(pieces.reduce((n,p)=>n+p.length,0));let k=0;for(const p of pieces){joined.set(p,k);k+=p.length;}
        out=joined;
      }
      replacements.set(path,out);
    }
    if(newUnions.size){
      const defaultName=Uint8Array.from([0x55,0,0x6e,0,0x69,0,0x6f,0,0x6e,0,0x73,0,0,0]);
      for(const id of newUnions.values())entries.push({id,raw:defaultName});
      replacements.set("unionnames/data",writeUnionNames(entries));
      const hdr=new Uint8Array(4);new DataView(hdr.buffer).setUint32(0,1,true);
      replacements.set("unionnames/header",hdr);
    }
    const synced=edits.map(e=>{
      if(same(e.before.unionId,e.after?.unionId))return e;
      return {
        before:Object.hasOwn(e.after||{},"unionId")?{...e.before,unionId:e.after.unionId}:(({unionId:_,...rest})=>rest)(e.before),
        after:e.after
      };
    });
    return {replacements,records,changes,newUnions,edits:synced};
  }
  // ------------------------------------------------------------------ component-owned pad edits
  const footprintPadNet=(pinNets,p)=>{
    const num=p?.number;
    if(pinNets&&num!=null&&num!==""){
      if(Object.hasOwn(pinNets,num))return pinNets[num]||"";
      return p.kind==="via"?(p.net||""):"";
    }
    return p?.net||"";
  };
  function footprintPads(streams,context,partEdits){
    const padEdits=context.footprintPadEdits||[];
    const pinNetEdits=(partEdits||[]).filter(e=>!same(e.before.pinNets,e.after.pinNets));
    const replacements=new Map(),records=[],changes=[];
    if(!padEdits.length&&!pinNetEdits.length)return {replacements,records,changes};
    const compPath="components6/data",compSrc=streams.get(compPath);
    if(!compSrc)fail(compPath,"The supported Components6 placement stream is missing.");
    const components=propBlocks(compSrc,compPath),ownerByRec=new Map();
    components.forEach(({raw},index)=>{
      const id=prop(raw,"ID",compPath),owner=id===undefined?index:Number(id);
      if(id!==undefined&&!/^\d+$/.test(id)||!Number.isInteger(owner)||owner<0||owner>=NONE)fail(compPath,"Component ownership is ambiguous.");
      ownerByRec.set(compPath+"#"+index,owner);
    });
    const padPath="pads6/data",padSrc=streams.get(padPath);
    if(!padSrc?.length)fail(padPath,"Source Pads6 stream is missing.");
    const padRows=primitiveFrames(padSrc,2,padPath);
    const pdv=new DataView(padSrc.buffer,padSrc.byteOffset,padSrc.byteLength);
    const ownerPads=new Map();
    padRows.forEach((row,idx)=>{
      if(row.geom.size<60)fail(padPath,"Truncated PCB pad record.");
      const owner=pdv.getUint16(row.geom.start+7,true);
      if(owner===NONE)return;
      if(!ownerPads.has(owner))ownerPads.set(owner,[]);
      ownerPads.get(owner).push(idx);
    });
    const resolveNet=createNetResolver(streams,replacements,context.afterDoc?.sourceRecordVersion>0);
    const byPadIndex=new Map();
    for(const edit of padEdits){
      const owner=ownerByRec.get(edit.componentSourceRecord);
      if(owner===undefined)fail(describeItem(edit.afterPart),"Source component is missing.");
      const padList=ownerPads.get(owner)||[];
      const streamIdx=padList[edit.padIndex];
      if(streamIdx===undefined)fail(describeItem(edit.afterPart),"Source footprint pad #"+edit.padIndex+" is missing.");
      const {beforePad,afterPad,afterPart}=edit;
      const fields=[...new Set([...Object.keys(beforePad),...Object.keys(afterPad)])].filter(k=>PAD_FIELDS.has(k)&&!same(beforePad[k],afterPad[k]));
      if(fields.includes("x")&&!fields.includes("y"))fields.push("y");
      if(fields.includes("y")&&!fields.includes("x"))fields.push("x");
      const afterNet=footprintPadNet(afterPart.pinNets,afterPad);
      const beforeNet=footprintPadNet(edit.beforePart?.pinNets,beforePad);
      if(afterNet!==beforeNet&&!fields.includes("net"))fields.push("net");
      if(!fields.length)continue;
      const [wx,wy]=Waffle.world([afterPad.x,afterPad.y],afterPart);
      const wAngle=(afterPad.angle||0)+(afterPart.angle||0);
      const afterWorld={...afterPad,x:wx,y:wy,angle:wAngle,net:afterNet};
      const label=describeItem(edit.afterPart)+" pad "+(afterPad.number||edit.padIndex+1);
      byPadIndex.set(streamIdx,{before:beforePad,after:afterWorld,fields,label});
    }
    // Pin-net changes on a component whose footprint definition itself wasn't changed.
    for(const {before,after} of pinNetEdits){
      const owner=ownerByRec.get(before.sourceRecord);
      if(owner===undefined)continue;
      const padList=ownerPads.get(owner)||[];
      const def=context.afterDefs?.get(after.def);
      const pads=(Waffle.placedFootprint(context.afterDefs,after,context.afterDoc)?.pads||[]).filter(p=>p.kind!=="via");
      pads.forEach((p,k)=>{
        const streamIdx=padList[k];
        if(streamIdx===undefined||byPadIndex.has(streamIdx))return;
        const oldNet=footprintPadNet(before.pinNets,p);
        const newNet=footprintPadNet(after.pinNets,p);
        if(oldNet===newNet)return;
        byPadIndex.set(streamIdx,{
          before:{...p,net:oldNet},
          after:{...p,net:newNet},
          fields:["net"],
          label:describeItem(after)+" pad "+(p.number||k+1)
        });
      });
    }
    if(!byPadIndex.size)return {replacements,records,changes};
    const rebuilt=new Map(),fullRecords=context.afterDoc?.sourceRecordVersion>0,copperMap=boardCopperMap(streams);
    for(const [idx,{before,after,fields,label}] of [...byPadIndex.entries()].sort((a,b)=>a[0]-b[0])){
      const row=padRows[idx];
      const patched=patchPadFrame(padSrc,row,before,after,fields,resolveNet,label,fullRecords?landShift(padSrc,row,fields,label):[0,0],copperMap);
      if(patched.changed){
        rebuilt.set(row.at,{end:row.end,record:patched.bytes});
        records.push(padPath+"#"+idx);
        for(const f of fields)changes.push({record:padPath+"#"+idx,object:label,field:f,before:before[f],after:after[f]});
      }
    }
    if(rebuilt.size){
      const pieces=[];let pos=0;
      for(const [at,{end,record}] of [...rebuilt].sort((a,b)=>a[0]-b[0])){pieces.push(padSrc.subarray(pos,at),record);pos=end;}
      pieces.push(padSrc.subarray(pos));
      replacements.set(padPath,R.concatBytes(pieces));
    }
    return {replacements,records,changes};
  }
  // ------------------------------------------------------------------ deleted footprints
  const deleteSafe=new Set([...indexFree,"polygons6","embeddedboards6","dimensions6","rules6","classes6","signalclasses","nets6","board6"]);
  function stripClassMembers(raw,deletedRefs,path){
    if(prop(raw,"KIND",path)!=="1"||yes(prop(raw,"SUPERCLASS",path)))return raw;
    const hasNul=raw.endsWith("\0"),body=hasNul?raw.slice(0,-1):raw;
    const tokens=body.split("|");
    let firstMember=-1,removed=false;
    const keptMembers=[],other=[];
    for(const tok of tokens){
      const m=/^M(\d+)=(.*)$/i.exec(tok);
      if(!m){other.push(tok);continue;}
      if(firstMember<0)firstMember=other.length;
      if(deletedRefs.has(m[2].trim()))removed=true;
      else keptMembers.push(m[2]);
    }
    if(!removed)return raw;
    const rebuiltMembers=keptMembers.map((name,i)=>"M"+i+"="+name);
    other.splice(firstMember,0,...rebuiltMembers);
    return other.join("|")+(hasNul?"\0":"");
  }
  function deleteFootprints(streams,context,result){
    const removedParts=(context.removals||[]).filter(i=>i.kind==="part");
    const replacements=new Map(),records=[],changes=[];
    if(!removedParts.length)return {replacements,records,changes};
    for(const [stream,bytes] of streams){
      const k=stream.split("/")[0];
      if(/\/data$/.test(stream)&&bytes.length&&!deleteSafe.has(k)&&!ancillary.has(k)&&!/^t.+viola(?:tion)?/.test(k))
        fail(stream,"Footprints cannot be removed because "+stream+" may reference component or primitive indices.");
    }
    const path="components6/data",source=streams.get(path);
    if(!source)fail(path,"The supported Components6 placement stream is missing.");
    const components=propBlocks(source,path),smart=smartUnionIds(streams),byOwner=new Set();
    let anyExplicit=false,allExplicit=true;
    const ownerAt=components.map(({raw},index)=>{
      const id=prop(raw,"ID",path);
      if(id===undefined)allExplicit=false;else anyExplicit=true;
      const owner=id===undefined?index:Number(id);
      if(id!==undefined&&!/^\d+$/.test(id)||!Number.isInteger(owner)||owner<0||owner>=NONE||byOwner.has(owner))fail(path,"Component ownership is ambiguous.");
      byOwner.add(owner);return owner;
    });
    if(anyExplicit&&!allExplicit)fail(path,"Mixed explicit and implicit component IDs cannot be renumbered safely.");
    const goneComps=new Set(),deletedOwners=new Set(),deletedRefs=new Set();
    for(const item of removedParts){
      const m=/^components6\/data#(0|[1-9]\d*)$/.exec(item.sourceRecord||"");
      if(!m||!components[+m[1]])fail(item.sourceRecord||"PCB","Source component is missing.");
      const idx=Number(m[1]),u=Number(prop(components[idx].raw,"UNIONINDEX",item.sourceRecord)||0);
      if(u&&smart.has(u))fail(item.sourceRecord,"Removing a footprint from a SmartUnion requires editing in Altium.");
      goneComps.add(idx);deletedOwners.add(ownerAt[idx]);
      if(item.ref)deletedRefs.add(item.ref.trim());
      const srcDes=prop(components[idx].raw,"SOURCEDESIGNATOR",path)||prop(components[idx].raw,"DESIGNATOR",path)||prop(components[idx].raw,"NAME",path);
      if(srcDes)deletedRefs.add(srcDes.trim());
      records.push(item.sourceRecord);changes.push({record:item.sourceRecord,object:describeItem(item),field:"Removed part",before:item.ref||item.id,after:"—"});
    }
    const compMap=new Map(),ownerMap=new Map();let nextComp=0;
    components.forEach((_,i)=>{
      if(!goneComps.has(i)){
        const ni=nextComp++;compMap.set(i,ni);
        if(i!==ni)result.renamed.set(path+"#"+i,path+"#"+ni);
        ownerMap.set(ownerAt[i],allExplicit?ownerAt[i]:ni);
      }
    });
    for(const sec of ["polygons6","embeddedboards6"]){
      const p=sec+"/data",b=streams.get(p);if(!b?.length)continue;
      const rows=propBlocks(b,p);let touched=false;
      for(const r of rows){
        const owned=prop(r.raw,"COMPONENT",p);
        if(owned===undefined)continue;
        const trimmed=owned.trim();
        if(!trimmed||trimmed==="-1")continue;
        if(!/^-?\d+$/.test(trimmed))fail(p,"A "+sec+" record has an unrecognized component owner.");
        const n=Number(trimmed);
        if(n<0||n===NONE)continue;
        if(deletedOwners.has(n))fail(p,"A deleted footprint owns an unsupported "+sec+" record.");
        if(!ownerMap.has(n))fail(p,"A "+sec+" record references an unknown component owner.");
        if(ownerMap.get(n)!==n){r.output=setProp(r.raw,"COMPONENT",String(ownerMap.get(n)),p);touched=true;}
      }
      if(touched)replacements.set(p,writeProps(b,rows));
    }
    let padGone=null,padMap=null,viaGone=null,viaMap=null;
    const sectionGone=new Map(),sectionMap=new Map();
    const primSections=["arcs6","pads6","vias6","tracks6","texts6","fills6","regions6","shapebasedregions6","componentbodies6","shapebasedcomponentbodies6"];
    for(const section of primSections){
      const p=section+"/data",src=replacements.get(p)||streams.get(p);
      if(!src?.length)continue;
      const type=types[section],rows=primitiveFrames(src,type,p),gone=new Set(),keep=[];
      let ownerChanged=false;
      const dv=new DataView(src.buffer,src.byteOffset,src.byteLength);
      rows.forEach((row,i)=>{
        if(row.geom.size<9)fail(p,"Missing footprint owner in primitive record.");
        const owner=dv.getUint16(row.geom.start+7,true);
        if(deletedOwners.has(owner)){gone.add(i);return;}
        keep.push({i,row,owner});
      });
      if(!gone.size&&allExplicit)continue;
      const outBytes=new Uint8Array(keep.reduce((n,{row})=>n+(row.end-row.at),0));
      let pos=0;const map=new Map();
      keep.forEach(({i,row,owner},newIdx)=>{
        map.set(i,newIdx);
        const slice=src.subarray(row.at,row.end);
        outBytes.set(slice,pos);
        if(owner!==NONE&&ownerMap.get(owner)!==owner){
          const no=ownerMap.get(owner);if(no===undefined)fail(p,"Component owner index out of range.");
          new DataView(outBytes.buffer).setUint16(pos+(row.geom.start-row.at)+7,no,true);
          ownerChanged=true;
        }
        pos+=slice.length;
      });
      if(gone.size){sectionGone.set(section,gone);sectionMap.set(section,map);}
      if(!gone.size&&!ownerChanged)continue;
      replacements.set(p,outBytes);
      if(gone.size){
        setHeaderCount(streams,replacements,section,rows.length,keep.length);
        for(const [itemId,rec] of result.appended){
          if(!rec.startsWith(p+"#"))continue;
          const idx=Number(rec.slice(p.length+1));
          result.appended.set(itemId,p+"#"+map.get(idx));
        }
        const prevTargets=new Set();
        for(const [orig,step] of [...result.renamed]){
          if(!step.startsWith(p+"#"))continue;
          const sIdx=Number(step.slice(p.length+1));
          if(gone.has(sIdx))result.renamed.delete(orig);
          else{
            const fIdx=map.get(sIdx);
            result.renamed.set(orig,p+"#"+fIdx);prevTargets.add(sIdx);
          }
        }
        const appendedSet=new Set([...result.appended.values()].filter(v=>v.startsWith(p+"#")).map(v=>Number(v.slice(p.length+1))));
        for(const [oldIdx,newIdx] of map){
          if(oldIdx!==newIdx&&!prevTargets.has(oldIdx)&&!appendedSet.has(newIdx))result.renamed.set(p+"#"+oldIdx,p+"#"+newIdx);
        }
        const combined=new Map(streams);for(const [k,v] of replacements)combined.set(k,v);
        renumber(combined,replacements,section,map,gone);
        if(section==="texts6"){
          renumberWideStrings(streams,replacements,rows,src,gone,map);
          renumberLetters(streams,replacements,gone,map);
        }
        if(section==="pads6"){padGone=gone;padMap=map;}
        if(section==="vias6"){viaGone=gone;viaMap=map;}
      }
    }
    // Check and renumber Dimensions6 safely (refuse if referencing deleted component/primitives).
    const dimPath="dimensions6/data",dimBytes=streams.get(dimPath);
    if(dimBytes?.length){
      const dimRows=dimensionRecords(dimBytes,dimPath);
      const chunks=[];let dimTouched=false;
      for(const row of dimRows){
        let nextRaw=row.raw;
        const comp=prop(nextRaw,"COMPONENT",dimPath);
        if(comp!==undefined&&comp!=="-1"&&Number(comp)!==NONE){
          const cn=Number(comp);
          if(deletedOwners.has(cn))fail(dimPath,"A dimension references a deleted footprint.");
          if(ownerMap.has(cn)&&ownerMap.get(cn)!==cn){nextRaw=setProp(nextRaw,"COMPONENT",String(ownerMap.get(cn)),dimPath);dimTouched=true;}
        }
        for(const ref of row.refs){
          if(sectionGone.get(ref.section)?.has(ref.index))fail(dimPath,"A dimension references a primitive of a deleted footprint.");
          const mapped=sectionMap.get(ref.section)?.get(ref.index);
          if(mapped!==undefined&&mapped!==ref.index){
            nextRaw=setProp(nextRaw,"REFERENCE"+ref.slot+"PRIM",String(mapped),dimPath);dimTouched=true;
          }
        }
        if(nextRaw===row.raw){chunks.push(dimBytes.subarray(row.pos,row.pos+6+row.len));}
        else{
          const rec=new Uint8Array(6+nextRaw.length),rv=new DataView(rec.buffer);
          rv.setUint16(0,row.kind,true);rv.setUint32(2,nextRaw.length,true);
          for(let i=0;i<nextRaw.length;i++)rec[6+i]=nextRaw.charCodeAt(i);
          chunks.push(rec);
        }
      }
      if(dimTouched)replacements.set(dimPath,R.concatBytes(chunks));
    }
    // Refuse deleting a component referenced by a From-To pin pair.
    const ftPath="fromtos6/data",ftBytes=streams.get(ftPath);
    if(ftBytes?.length&&deletedRefs.size){
      const deletedUpper=new Set([...deletedRefs].map(r=>r.toUpperCase()));
      for(const r of propBlocks(ftBytes,ftPath)){
        for(const end of ["FROM","TO"]){
          const val=String(prop(r.raw,end,ftPath)||"").trim(),dash=val.lastIndexOf("-");
          if(dash>0&&deletedUpper.has(val.slice(0,dash).toUpperCase()))fail(ftPath,"A from-to pin pair references a deleted footprint.");
        }
      }
    }
    // Clean deleted component refs from Classes6 KIND=1 component classes.
    const clsPath="classes6/data",clsBytes=streams.get(clsPath);
    if(clsBytes?.length&&deletedRefs.size){
      const clsRows=propBlocks(clsBytes,clsPath);let clsTouched=false;
      for(const r of clsRows){
        const cleaned=stripClassMembers(r.raw,deletedRefs,clsPath);
        if(cleaned!==r.raw){r.output=cleaned;clsTouched=true;}
      }
      if(clsTouched)replacements.set(clsPath,writeProps(clsBytes,clsRows));
    }
    if(padGone?.size||viaGone?.size)renumberDrillManager(streams,replacements,padGone,padMap,viaGone,viaMap);
    const ppPath="primitiveparameters/data",ppBytes=streams.get(ppPath);
    if(ppBytes?.length){
      const secByObj=new Map(Object.entries(objectNames).map(([sec,name])=>[name.toLowerCase(),sec]));
      const rows=propBlocks(ppBytes,ppPath),keep=[];let touched=false,oldHdr=0,keptHdr=0;
      for(let i=0;i<rows.length;){
        const r=rows[i];
        const primId=prop(r.raw,"PRIMITIVEID",ppPath);
        if(primId===undefined)fail(ppPath,"Unexpected PrimitiveParameters row framing.");
        oldHdr++;
        const count=Number(prop(r.raw,"COUNT",ppPath)||0);
        if(!Number.isInteger(count)||count<0||i+1+count>rows.length)fail(ppPath,"Invalid PrimitiveParameters group count.");
        const idVal=(prop(r.raw,"ID",ppPath)||"").trim();
        const m=/^([A-Za-z]+)#(\d+)$/.exec(idVal);
        if(m){
          const kindKey=m[1].toLowerCase(),idx=Number(m[2]);
          if(kindKey==="component"){
            if(goneComps.has(idx)){touched=true;i+=1+count;continue;}
            if(!compMap.has(idx))fail(ppPath,"PrimitiveParameters references an unknown component index ("+idVal+").");
            if(compMap.get(idx)!==idx){r.output=setProp(r.raw,"ID",m[1]+"#"+compMap.get(idx),ppPath);touched=true;}
          }else if(secByObj.has(kindKey)){
            const sec=secByObj.get(kindKey);
            if(sectionGone.get(sec)?.has(idx)){touched=true;i+=1+count;continue;}
            if(sectionMap.has(sec)){
              const mapped=sectionMap.get(sec).get(idx);
              if(mapped===undefined)fail(ppPath,"PrimitiveParameters references an unknown primitive index ("+idVal+").");
              if(mapped!==idx){r.output=setProp(r.raw,"ID",m[1]+"#"+mapped,ppPath);touched=true;}
            }
          }else if(sectionGone.size||goneComps.size){
            fail(ppPath,"PrimitiveParameters references an unsupported primitive group ("+idVal+").");
          }
        }else if(primId.trim().toLowerCase()!=="board"&&(sectionGone.size||goneComps.size)){
          fail(ppPath,"PrimitiveParameters uses an unrecognized ID ("+idVal+").");
        }
        keptHdr++;
        for(let k=0;k<=count;k++)keep.push(rows[i+k]);
        i+=1+count;
      }
      if(touched){
        replacements.set(ppPath,writeProps(ppBytes,keep));
        setHeaderCount(streams,replacements,"primitiveparameters",oldHdr,keptHdr);
      }
    }
    renumber(streams,replacements,"components6",compMap,goneComps);
    const keptComps=components.filter((_,i)=>!goneComps.has(i));
    replacements.set(path,writeProps(source,keptComps));
    setHeaderCount(streams,replacements,"components6",components.length,keptComps.length);
    return {replacements,records,changes};
  }
  // ------------------------------------------------------------------ added footprints
  // Added-footprint primitives in the shared layouts (altium-records.js), with values the PcbDoc can hold.
  const unitsOf=label=>(v,positive)=>units(v,label,positive);
  const buildBinaryTrack=(a,b,layerByte,width,owner,netIdx,opts,label)=>R.trackRecord(a,b,layerByte,width,{net:netIdx,owner,keepout:!!opts?.keepout,keepoutRestrictions:opts?.keepoutRestrictions},unitsOf(label));
  const buildBinaryArc=(c,r,startDeg,endDeg,layerByte,width,owner,netIdx,opts,label)=>R.arcRecord(c,r,startDeg,endDeg,layerByte,width,{net:netIdx,owner,keepout:!!opts?.keepout,keepoutRestrictions:opts?.keepoutRestrictions},unitsOf(label));
  const buildBinaryFill=(x1,y1,x2,y2,angleDeg,layerByte,owner,netIdx,opts,label)=>R.fillRecord(x1,y1,x2,y2,angleDeg,layerByte,{net:netIdx,owner,keepout:!!opts?.keepout,keepoutRestrictions:opts?.keepoutRestrictions},unitsOf(label));
  const buildBinaryVia=(o,pos,owner,netIdx,label)=>R.viaRecord(o,pos,{net:netIdx,owner},unitsOf(label));
  const buildBinaryText=(o,layerByte,owner,wideIdx,role,label)=>R.textRecord(o,layerByte,wideIdx,role,{owner},unitsOf(label),globalThis.WafflePCBText);
  function buildWideStringEntry(idx,text){
    // An empty text is a length alone (R.wideStringRows).
    const str=String(text??""),size=(str.length+1)*2,enc=new Uint8Array(str?size:0),ev=new DataView(enc.buffer);
    for(let i=0;i<str.length;i++)ev.setUint16(i*2,str.charCodeAt(i),true);
    const out=new Uint8Array(8+enc.length),ov=new DataView(out.buffer);
    ov.setUint32(0,idx>>>0,true);ov.setUint32(4,size,true);
    out.set(enc,8);
    return out;
  }
  const buildContourRecord=(type,layerByte,owner,netIdx,rings,contourSegs,propsStr,extended,keepout,label)=>R.contourRecord(type,layerByte,rings,contourSegs,propsStr,extended,{net:netIdx,owner,keepout},unitsOf(label));
  function buildGuidRow(codeVal,primIdx,seed){
    const out=new Uint8Array(24),dv=new DataView(out.buffer);
    dv.setUint32(0,codeVal>>>0,true);dv.setUint32(4,primIdx>>>0,true);
    const hex=R.guid(seed).replace(/[{} -]/g,"");
    for(let i=0;i<16;i++)out[8+i]=parseInt(hex.slice(i*2,i*2+2),16);
    return out;
  }
  function decodeBase64Bytes(b64){
    if(globalThis.WaffleBase64?.decode)return globalThis.WaffleBase64.decode(b64);
    const bin=atob(b64),out=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);
    return out;
  }
  function addFootprints(streams,context,result){
    const addedParts=(context.additions||[]).filter(i=>i.kind==="part");
    const replacements=new Map(),records=[],changes=[],appended=new Map();
    if(!addedParts.length)return {replacements,records,changes,appended};
    const compPath="components6/data",compSrc=streams.get(compPath)||new Uint8Array(0);
    const components=compSrc.length?propBlocks(compSrc,compPath):[];
    let anyExplicit=false,allExplicit=components.length>0,maxOwner=-1;
    const usedUids=new Set();
    components.forEach(({raw},index)=>{
      const id=prop(raw,"ID",compPath),uid=prop(raw,"UNIQUEID",compPath);
      if(uid)usedUids.add(uid.toUpperCase());
      if(id===undefined)allExplicit=false;else anyExplicit=true;
      const owner=id===undefined?index:Number(id);
      if(id!==undefined&&!/^\d+$/.test(id)||!Number.isInteger(owner)||owner<0||owner>=NONE)fail(compPath,"Component ownership is ambiguous.");
      if(owner>maxOwner)maxOwner=owner;
    });
    if(anyExplicit&&!allExplicit)fail(compPath,"Mixed explicit and implicit component IDs cannot be extended safely.");
    const nextUid=seed=>{
      for(let n=0;;n++){
        const u=R.uniqueId("Waffle/Pcb/"+seed+"/"+n);
        if(!usedUids.has(u)){usedUids.add(u);return u;}
      }
    };
    const resolveNet=createNetResolver(streams,replacements,context.afterDoc?.sourceRecordVersion>0);
    const secCount=sec=>{
      const hdr=replacements.get(sec+"/header")||streams.get(sec+"/header");
      const data=replacements.get(sec+"/data")||streams.get(sec+"/data");
      if(sec==="widestrings6"){
        const entries=data?.length?R.wideStringRows(data):[];
        if(!entries)fail("widestrings6/data","Unfamiliar WideStrings6 record framing.");
        if(hdr?.length===4&&new DataView(hdr.buffer,hdr.byteOffset,hdr.byteLength).getUint32(0,true)!==entries.length)
          fail("widestrings6/header","The record count differs from the stream.");
        return entries.length;
      }
      if(hdr?.length===4)return new DataView(hdr.buffer,hdr.byteOffset,hdr.byteLength).getUint32(0,true);
      if(!data?.length)return 0;
      if(sec==="components6")return components.length;
      const t=types[sec];
      return t?primitiveFrames(data,t,sec+"/data").length:0;
    };
    const buckets=new Map();
    const bucket=sec=>{
      if(!buckets.has(sec)){const n=secCount(sec);buckets.set(sec,{origCount:n,count:n,chunks:[]});}
      return buckets.get(sec);
    };
    const pushPrim=(sec,bytes)=>{
      const b=bucket(sec),idx=b.count++;
      b.chunks.push(bytes);
      return idx;
    };
    // Track existing PrimitiveGuids and UniqueIDPrimitiveInformation if non-empty in source.
    const origGuids=streams.get("primitiveguids/data"),hasGuids=!!origGuids?.length;
    const newGuids=[];
    const noteGuid=(sec,idx,seed)=>{if(hasGuids&&guidCodes[sec])newGuids.push(buildGuidRow(guidCodes[sec],idx,seed));};
    const origUidInfo=streams.get("uniqueidprimitiveinformation/data"),hasUidInfo=!!origUidInfo?.length;
    const newUidInfos=[];
    const notePadUid=(idx,seed)=>{
      if(!hasUidInfo)return;
      newUidInfos.push(R.textBlock(R.record([["PRIMITIVEINDEX",idx],["PRIMITIVEOBJECTID","Pad"],["UNIQUEID",nextUid("paduid/"+seed)]])));
    };
    // Track existing Models/Data for STEP body reuse or new embed.
    const existingModels=new Map();
    const modelSrc=streams.get("models/data")||new Uint8Array(0);
    const modelRows=modelSrc.length?propBlocks(modelSrc,"models/data"):[];
    modelRows.forEach(({raw},i)=>{const mid=prop(raw,"ID","models/data");if(mid)existingModels.set(mid.trim().toUpperCase(),i);});
    const newModelMeta=[];
    const bodyModelCatalog=new Map((context.afterDoc?.bodyModels||[]).map(a=>[a.id,a]));
    const embeddedFpAssets=new Map();
    const ensureStepModel=(b,fp,label,fromFp=false)=>{
      const fpRaw=fp?.bodyModels?.find(a=>a.id===b.modelId);
      const useFp=!!b.footprintModel||(fromFp&&!!fpRaw);
      if(!useFp&&b.modelId&&existingModels.has(b.modelId.trim().toUpperCase()))return {id:b.modelId,embed:true};
      const rawAsset=useFp?fpRaw:(bodyModelCatalog.get(b.modelId)||fpRaw);
      if(useFp&&rawAsset&&embeddedFpAssets.has(rawAsset))return embeddedFpAssets.get(rawAsset);
      const actual=rawAsset?.assetId?((useFp?fp?.bodyModels?.find(a=>a.id===rawAsset.assetId):(bodyModelCatalog.get(rawAsset.assetId)||fp?.bodyModels?.find(a=>a.id===rawAsset.assetId)))||rawAsset):rawAsset;
      let zlibBytes=null,checksum=rawAsset?.checksum;
      if(actual?.zlib){zlibBytes=decodeBase64Bytes(actual.zlib);}
      else if(typeof actual?.stepText==="string"){
        const rawBytes=new TextEncoder().encode(actual.stepText);
        zlibBytes=globalThis.WaffleAltiumLibraryExport?.zlibCompress?.(rawBytes)||null;
        if(checksum==null&&globalThis.WaffleZip?.crc32)checksum=globalThis.WaffleZip.crc32(rawBytes);
      }
      const idx=modelRows.length+newModelMeta.length;
      const uniqueModelId=(preferred,seed)=>{
        let id=preferred||R.guid(seed);
        for(let n=0;existingModels.has(id.trim().toUpperCase());n++)id=R.guid(seed+"/"+n);
        return id;
      };
      if(!zlibBytes?.length){
        const id=useFp?uniqueModelId(b.modelId,"Waffle/FpModel/"+idx+"/"+(rawAsset?.file||label)):(b.modelId||R.guid(label));
        if(useFp&&id!==b.modelId)existingModels.set(id.trim().toUpperCase(),-1);
        const info={id,embed:false,file:rawAsset?.file||""};
        if(useFp&&rawAsset)embeddedFpAssets.set(rawAsset,info);
        return info;
      }
      const mid=useFp?uniqueModelId(b.modelId,"Waffle/FpModel/"+idx+"/"+(rawAsset?.file||label)):(b.modelId||R.guid("Waffle/Model/"+idx+"/"+label));
      const fileName=(rawAsset?.file||"model.step").split(/[\\/]/).pop()||"model.step";
      const recStr=R.record([["EMBED","TRUE"],["MODELSOURCE","Undefined"],["ID",mid],["ROTX","0.000"],["ROTY","0.000"],["ROTZ","0.000"],["DZ",0],["CHECKSUM",(checksum??0)|0],["NAME",fileName]]).slice(1);
      newModelMeta.push(R.textBlock(recStr));
      replacements.set("models/"+idx,zlibBytes);
      existingModels.set(mid.trim().toUpperCase(),idx);
      const info={id:mid,embed:true,file:fileName,checksum:(checksum??0)|0};
      if(useFp&&rawAsset)embeddedFpAssets.set(rawAsset,info);
      return info;
    };
    const hasShapeRegs=streams.has("shapebasedregions6/data");
    const hasShapeBodies=streams.has("shapebasedcomponentbodies6/data");
    const newParamBlocks=[];let newParamHeaders=0;
    const origPP=streams.get("primitiveparameters/data"),hasPP=streams.has("primitiveparameters/data");

    // The board's signal layers in Waffle physical keys, mapped to Altium bytes through Board6/Data.
    const copperMap=boardCopperMap(streams);
    const signalLayers=()=>{
      if(copperMap)return [...copperMap.toByte.keys()].filter(k=>!copperMap.planes.has(k));
      const S=globalThis.WaffleStackup;
      const own=S?S.copperOf(S.get(context.afterDoc,context.afterDefs)).filter(l=>l.type==="Signal").map(l=>l.key):[];
      return own.length?own:["Top","Bottom"];
    };
    const sourceViaLayer=(l,fallback,label)=>{
      const b=copperCode(l||fallback,copperMap,false);
      if(!b)fail(label,"Unsupported via layer: "+(l||fallback));
      return b===1?"Top":b===32?"Bottom":"Inner "+(b-1);
    };
    const newCompBlocks=[];
    let nextCompIdx=components.length;
    for(const item of addedParts){
      const label=describeItem(item);
      if(item.unionId)fail(label,"Adding a footprint directly into a union requires editing in Altium.");
      if(!context.afterDoc?.sourceLockVersion&&item.locked===true)fail(label,"Locking a source object requires editing in Altium.");
      const def=context.afterDefs?.get(item.def);
      const fp=Waffle.placedFootprint(context.afterDefs,item,context.afterDoc);
      if(!fp)fail(label,"Added footprint has no library geometry.");
      if(context.afterDoc?.sourceDrillDrawing&&fp.pads?.some(p=>p.drill>0))
        fail(label,"The board's drill drawing lists its holes by index. Add a part with holes in Altium, or export as KiCad / Save as Waffle project.");
      const compIdx=nextCompIdx++;
      const owner=allExplicit?++maxOwner:compIdx;
      if(owner>=NONE)fail(label,"Maximum number of PCB components exceeded.");
      const side=item.layer==="Bottom"?"Bottom":"Top";
      const {item:frame,footprint:localFp}=Waffle.pcbMirror.placed(item,fp);
      const place=p=>Waffle.world(p,frame);
      const partAngle=frame.angle||0;
      const boardLabels=Array.isArray(item.boardLabels)?item.boardLabels:null;
      const hiddenLabels=Array.isArray(item.hiddenBoardLabels)?item.hiddenBoardLabels:null;
      const nameOn=item.showRef??(boardLabels?boardLabels.some(a=>a.field==="ref"):hiddenLabels?!hiddenLabels.some(a=>a.field==="ref"):true);
      const commentOn=item.showValue??(boardLabels?boardLabels.some(a=>a.field==="value"):false);
      const compUid=nextUid("comp/"+item.id);
      const ownName=R.cleanField(fp.name||def.name||item.ref||"Footprint").trim(),pattern=R.plainName(ownName);
      const rotAlt=R.mod((Waffle.pcbMirror.turned(def,context.afterDefs,item)?180:0)-(item.angle||0),360);
      const compFields=[
        ...(allExplicit?[["ID",owner]]:[]),
        ["SELECTION","FALSE"],["LAYER",side==="Bottom"?"BOTTOM":"TOP"],
        ["LOCKED",item.locked===true?"TRUE":"FALSE"],["POLYGONOUTLINE","FALSE"],
        ["USERROUTED","TRUE"],["KEEPOUT","FALSE"],["PRIMITIVELOCK","TRUE"],
        ["X",milText(units(item.x,label))],["Y",milText(units(-item.y,label))],
        ["PATTERN",pattern],...(pattern===ownName?[]:[["FOOTPRINTDESCRIPTION",R.nameFirst(ownName,fp.description||"")]]),
        ["NAMEON",nameOn?"TRUE":"FALSE"],["COMMENTON",commentOn?"TRUE":"FALSE"],
        ["GROUPNUM",0],["COUNT",0],
        ["ROTATION",delphiFloat(Math.abs(rotAlt-360)<1e-12||Math.abs(rotAlt)<1e-12?0:rotAlt)],
        ...(Number.isFinite(item.height)?[["HEIGHT",milText(units(item.height,label))]]:[]),
        ...R.componentKindFields(Waffle.componentKind(item)),
        ["UNIONINDEX",0],["SOURCEDESIGNATOR",item.ref||""],["SOURCECOMMENT",item.value||""],
        ["UNIQUEID",compUid]
      ];
      newCompBlocks.push(R.textBlock(R.pcbRecord(compFields)));
      noteGuid("components6",compIdx,"comp/"+item.id);
      appended.set(item.id,compPath+"#"+compIdx);
      records.push(compPath+"#"+compIdx);
      changes.push({record:compPath+"#"+compIdx,object:label,field:"Added part",before:"—",after:[item.x,item.y]});

      // Emit designator & comment Texts6 (+ WideStrings6)
      const emitRoleText=(a,role,textVal)=>{
        const tl=a.layer||(role==="designator"?(side==="Bottom"?"Bottom silk":"Silk"):"Mechanical 13");
        const lb=R.pcbLayerToByte(tl);
        if(!lb)return;
        const q=place(a.at);
        const wsIdx=pushPrim("widestrings6",buildWideStringEntry(bucket("widestrings6").count,textVal));
        const tIdx=pushPrim("texts6",buildBinaryText({...a,x:q[0],y:q[1],angle:(a.angle||0)+partAngle,text:textVal},lb,owner,wsIdx,role,label));
        noteGuid("texts6",tIdx,"text/"+item.id+"/"+tIdx);
      };
      const allLabels=[...(boardLabels||[]),...(hiddenLabels||[])];
      if(allLabels.length){
        for(const a of allLabels)emitRoleText(a,a.field==="value"?"comment":"designator",a.field==="value"?(item.value||""):(item.ref||""));
      }else{
        const box=Waffle.bounds(Waffle.symbolPoints(localFp))||[0,0,0,0];
        emitRoleText({at:[(box[0]+box[2])/2,box[1]-.7],angle:0,size:1,width:.15,layer:side==="Bottom"?"Bottom silk":"Silk",mirrored:side==="Bottom"},"designator",item.ref||"");
        emitRoleText({at:[(box[0]+box[2])/2,box[3]+1],angle:0,size:1,width:.15,layer:side==="Bottom"?"Bottom silk":"Silk",mirrored:side==="Bottom"},"comment",item.value||"");
      }

      // Emit pads & footprint vias
      let padSeq=0,customPadSeq=0;
      for(const p of localFp.pads||[]){
        const netName=footprintPadNet(item.pinNets,p);
        const netIdx=resolveNet(netName,label,true);
        const pos=place([p.x,p.y]);
        if(p.kind==="via"){
          if(p.stackMode&&p.stackMode!=="simple"||p.backdrill||p.shape&&p.shape!=="round")
            fail(label,"A footprint via with a layer stack, a shape of its own or a back-drill cannot be written to this Altium source format yet. Make it a plain via in the footprint, or export as KiCad / Save as Waffle project.");
          const vIdx=pushPrim("vias6",buildBinaryVia({...p,fromLayer:sourceViaLayer(p.fromLayer,"Top",label),toLayer:sourceViaLayer(p.toLayer,"Bottom",label)},pos,owner,netIdx,label));
          noteGuid("vias6",vIdx,"via/"+item.id+"/"+vIdx);
          continue;
        }
        const drill=p.drill>0?p.drill:0;
        const customPoly=!p.holeOnly&&String(p.shape||"").toLowerCase()==="custom"&&Array.isArray(p.poly)&&p.poly.length>=3&&p.poly.every(q=>Number.isFinite(q?.[0])&&Number.isFinite(q?.[1]))?p.poly:null;
        if(customPoly){
          let pw=p.w||0,ph=p.h||0;
          if(!(pw>0&&ph>0)){
            const b=Waffle.bounds(customPoly);
            if(b){if(!(pw>0))pw=b[2]-b[0];if(!(ph>0))ph=b[3]-b[1];}
          }
          const anchor=Math.max(drill>0?drill:UNIT,R.inscribedPadSize(customPoly,pw,ph,drill));
          const padWorld={...p,x:pos[0],y:pos[1],w:anchor,h:anchor,shape:"round",stackMode:undefined,padStack:undefined,angle:(p.angle||0)+partAngle};
          const localPadIdx=padSeq++;
          const pIdx=pushPrim("pads6",buildBinaryPad(padWorld,owner,netIdx,label,copperMap));
          noteGuid("pads6",pIdx,"pad/"+item.id+"/"+localPadIdx);
          notePadUid(pIdx,item.id+"/"+(localPadIdx+1));
          const tag="cp"+(++customPadSeq);
          const padFrame={x:p.x,y:p.y,angle:p.angle||0};
          const ring=customPoly.map(q=>place(Waffle.world(q,padFrame)));
          const targetLayers=drill>0?signalLayers():[p.layer||"Top"];
          for(const tl of targetLayers){
            const lb=sourceLayerByte(tl,copperMap,false),ln=sourceLayerName(tl,copperMap,false);
            if(!lb||!ln)fail(label,"Unsupported pad layer: "+tl);
            const rProps=R.record([
              ["V7_LAYER",ln],["KIND",0],["SUBPOLYINDEX",-1],["ISBOARDCUTOUT","FALSE"],
              ["WAFFLE.CUSTOMPAD",tag],["WAFFLE.CUSTOMPADINDEX",localPadIdx],
              ["WAFFLE.CUSTOMPADW",R.mil(pw)],["WAFFLE.CUSTOMPADH",R.mil(ph)],
              ...R.expansionFields(p)
            ]).slice(1);
            const flatRec=buildContourRecord(11,lb,owner,netIdx,[ring],null,rProps,false,false,label);
            if(flatRec){const rIdx=pushPrim("regions6",flatRec);noteGuid("regions6",rIdx,"reg/"+item.id+"/"+rIdx);}
            if(hasShapeRegs){
              const shapeRec=buildContourRecord(11,lb,owner,netIdx,[ring],null,rProps,true,false,label);
              if(shapeRec){const srIdx=pushPrim("shapebasedregions6",shapeRec);noteGuid("shapebasedregions6",srIdx,"sreg/"+item.id+"/"+srIdx);}
            }
          }
          continue;
        }
        if([p,...Object.values(p.padStack||{})].some(row=>R.isRoundRectShape(row?.shape)&&!R.wholeCornerPercent(p,row)))(result.notes||=new Set()).add(R.CORNER_NOTE);
        const padWorld={...p,x:pos[0],y:pos[1],angle:(p.angle||0)+partAngle};
        if(p.padStack)padWorld.padStack=Object.fromEntries(Object.entries(p.padStack).map(([k,land])=>{
          if(land?.x==null)return [k,land];
          const [x,y]=place([land.x,land.y]);return [k,{...land,x,y}];
        }));
        const pIdx=pushPrim("pads6",buildBinaryPad(padWorld,owner,netIdx,label,copperMap));
        noteGuid("pads6",pIdx,"pad/"+item.id+"/"+(padSeq++));
        notePadUid(pIdx,item.id+"/"+padSeq);
      }

      // Emit footprint shapes
      for(const s of (localFp.shapes||[]).flatMap(s=>[s,...R.edgeStrokes(s,globalThis.WaffleBoardShape)])){
        const isKeepLayer=/^keep-?out/i.test(s.layer||"");
        const keep=s.keepout===true||isKeepLayer;
        const rawLayer=s.layer||(s.style==="package"?"Mechanical 13":side==="Bottom"?"Bottom silk":"Silk");
        const layerByte=isKeepLayer?56:sourceLayerByte(rawLayer,copperMap,true);
        const layerName=isKeepLayer?"KEEPOUT":sourceLayerName(rawLayer,copperMap,true)||rawLayer;
        if(!layerByte)fail(label,"Unsupported footprint shape layer: "+rawLayer);
        const netIdx=s.net?resolveNet(s.net,label,true):NONE;
        const keepOpts={keepout:keep,keepoutRestrictions:s.keepoutRestrictions};
        if(R.ownOpening(s))(result.notes||=new Set()).add(R.OPENING_NOTE);
        if(s.kind==="text"||/** @type {string} */(s.kind)==="label"){
          if(!s.text&&s.kind==="text")continue;
          const q=place([s.x,s.y]);
          const wsIdx=pushPrim("widestrings6",buildWideStringEntry(bucket("widestrings6").count,s.text||""));
          const tIdx=pushPrim("texts6",buildBinaryText({...s,x:q[0],y:q[1],angle:(s.angle||0)+partAngle},layerByte,owner,wsIdx,null,label));
          noteGuid("texts6",tIdx,"text/"+item.id+"/"+tIdx);
          continue;
        }
        if(s.kind==="circle"){
          if(s.fill&&s.r>0){
            const ring=[],r=s.r+(s.width>0?s.width/2:0);for(let k=0;k<32;k++){const a=(k/32)*Math.PI*2;ring.push(place([s.x+r*Math.cos(a),s.y+r*Math.sin(a)]));}
            const rProps=R.record([["V7_LAYER",layerName],["KIND",0],["SUBPOLYINDEX",-1],["ISBOARDCUTOUT","FALSE"],...(keep?[["KEEPOUT","TRUE"]]:[])]).slice(1);
            const rIdx=pushPrim("regions6",buildContourRecord(11,layerByte,owner,netIdx,[ring],null,rProps,false,keep,label));
            noteGuid("regions6",rIdx,"reg/"+item.id+"/"+rIdx);
            if(hasShapeRegs){const srIdx=pushPrim("shapebasedregions6",buildContourRecord(11,layerByte,owner,netIdx,[ring],null,rProps,true,keep,label));noteGuid("shapebasedregions6",srIdx,"sreg/"+item.id+"/"+srIdx);}
          }else{
            const aIdx=pushPrim("arcs6",buildBinaryArc(place([s.x,s.y]),s.r,0,360,layerByte,s.width??.12,owner,netIdx,keepOpts,label));
            noteGuid("arcs6",aIdx,"arc/"+item.id+"/"+aIdx);
          }
          continue;
        }
        const arc=Waffle.pathArc(s);
        if(arc&&!s.fill){
          const trArc=Waffle.transformArc(arc,place,partAngle,false);
          const start=R.mod(trArc.ccw?trArc.start:trArc.end,360);
          const full=Math.abs(Waffle.arcSweep(trArc))===360;
          const end=full?start+360:R.mod(trArc.ccw?trArc.end:trArc.start,360);
          const aIdx=pushPrim("arcs6",buildBinaryArc(trArc.c,trArc.r,start,end,layerByte,s.width??.1,owner,netIdx,keepOpts,label));
          noteGuid("arcs6",aIdx,"arc/"+item.id+"/"+aIdx);
          continue;
        }
        const pts=(s.points||[]).map(place);
        if(pts.length<2)continue;
        if((s.fill||s.cutout)&&pts.length>=3){
          const shape=globalThis.WaffleBoardShape?.regionOf?.(s);
          const hasMask=Number.isFinite(s.maskExpansion)||Number.isFinite(s.pasteExpansion);
          let handledFill=false;
          if(!shape&&!s.cutout&&!hasMask&&(s.fillRect||s.width!==0)){
            let ps=pts;if(ps.length===5&&Waffle.same(ps[0],ps[4]))ps=ps.slice(0,-1);
            if(ps.length===4){
              const [a,b,c,d]=ps,u=[b[0]-a[0],b[1]-a[1]],v=[c[0]-b[0],c[1]-b[1]];
              const rw=Math.hypot(...u),rh=Math.hypot(...v);
              if(rw>0&&rh>0&&Math.abs(u[0]*v[0]+u[1]*v[1])<=1e-7*rw*rh&&Math.hypot(c[0]-u[0]-d[0],c[1]-u[1]-d[1])<=1e-6){
                const cx=(a[0]+c[0])/2,cy=(a[1]+c[1])/2,ang=Math.atan2(u[1],u[0])*180/Math.PI;
                const fIdx=pushPrim("fills6",buildBinaryFill(cx-rw/2,cy+rh/2,cx+rw/2,cy-rh/2,ang,layerByte,owner,netIdx,keepOpts,label));
                noteGuid("fills6",fIdx,"fill/"+item.id+"/"+fIdx);
                handledFill=true;
              }
            }
          }
          if(!handledFill){
            const S=globalThis.WaffleBoardShape;
            const placedContour=shape&&S?S.placeContour(shape.contour,place,partAngle,false):null;
            const outerRing=placedContour?S.flattenContour(placedContour):pts;
            const holeRings=shape&&S?shape.cutouts.map(c=>S.flattenContour(S.placeContour(c,place,partAngle,false))):[];
            const rFields=[
              ["V7_LAYER",layerName],["KIND",s.cutout?1:0],["SUBPOLYINDEX",-1],["ISBOARDCUTOUT","FALSE"],
              ...(keep?[["KEEPOUT","TRUE"],...(s.keepoutRestrictions!=null?[["KEEPOUTRESTRICTIONS",s.keepoutRestrictions]]:[])]:[]),
              ...R.expansionFields(s)
            ];
            const rProps=R.record(rFields).slice(1);
            const flatRec=buildContourRecord(11,layerByte,owner,netIdx,[outerRing,...holeRings],null,rProps,false,keep,label);
            if(flatRec){const rIdx=pushPrim("regions6",flatRec);noteGuid("regions6",rIdx,"reg/"+item.id+"/"+rIdx);}
            if(hasShapeRegs){
              const shapeRec=buildContourRecord(11,layerByte,owner,netIdx,[outerRing,...holeRings],placedContour,rProps,true,keep,label);
              if(shapeRec){const srIdx=pushPrim("shapebasedregions6",shapeRec);noteGuid("shapebasedregions6",srIdx,"sreg/"+item.id+"/"+srIdx);}
            }
          }
          continue;
        }
        const closed=(s.closed||s.fill)&&pts.length>=3&&!Waffle.same(pts[0],pts.at(-1))?[...pts,pts[0]]:pts;
        for(let k=1;k<closed.length;k++){
          // Two points on one spot are a dot, a zero-length track.
          if(closed.length>2&&Waffle.same(closed[k-1],closed[k]))continue;
          const tIdx=pushPrim("tracks6",buildBinaryTrack(closed[k-1],closed[k],layerByte,s.width??.1,owner,netIdx,keepOpts,label));
          noteGuid("tracks6",tIdx,"trk/"+item.id+"/"+tIdx);
        }
      }

      // Emit 3D bodies (ComponentBodies6 + ShapeBasedComponentBodies6 + Models)
      const partBodies=item.bodies3d?.length?item.bodies3d:fp.bodies3d;
      if(partBodies?.length){
        for(const b of partBodies){
          const bLayer=b.layer||"Mechanical 13";
          const lb=R.pcbLayerToByte(bLayer)||69;
          const ln=R.pcbLayerToName(bLayer)||bLayer;
          const sideFlipped=side!==(b.ownerSide||side);
          const mirrorX=sideFlipped!==!!item.mirror;
          const bSide=sideFlipped?(b.side==="Bottom"?"Top":"Bottom"):(b.side||side);
          const worldB=q=>Waffle.world(mirrorX?[-q[0],q[1]]:q,frame);
          const rings=(b.rings||[]).map(r=>r.map(worldB));
          const contourB=b.contour?.length?b.contour.map(g=>g.kind==="line"?{kind:"line",a:worldB(g.a),b:worldB(g.b)}:Waffle.transformArc(g,worldB,partAngle,mirrorX)):null;
          const atW=worldB(b.at||[0,0]);
          const rot2d=R.mod((mirrorX?180-(b.angle||0):(b.angle||0))-partAngle,360);
          const modelType=b.type==="step"?1:b.type==="extruded"?0:(Number(b.modelType)||0);
          const stepInfo=b.type==="step"?ensureStepModel(b,fp,label,!item.bodies3d?.length):null;
          const bFields=[
            ["V7_LAYER",ln],["NAME"," "],["KIND",0],["SUBPOLYINDEX",-1],["UNIONINDEX",0],
            ["ARCRESOLUTION","0.5mil"],["ISSHAPEBASED","TRUE"],
            ["STANDOFFHEIGHT",milText(units(b.minZ||0,label))],["OVERALLHEIGHT",milText(units(b.maxZ||0,label))],
            ["BODYPROJECTION",bSide==="Bottom"?1:0],
            ...(b.color!=null?[["BODYCOLOR3D",b.color]]:[]),...(b.opacity!=null?[["BODYOPACITY3D",b.opacity]]:[]),
            ["IDENTIFIER",R.encodeWideText(b.identifier||"")],
            ["MODELID",stepInfo?.id||b.modelId||R.guid(item.id+"/body")],
            ["MODEL.MODELTYPE",modelType],
            ["MODEL.2D.X",milText(units(atW[0],label))],["MODEL.2D.Y",milText(units(-atW[1],label))],
            ["MODEL.2D.ROTATION","0.000"],
            ["MODEL.3D.ROTX",b.rotation?.[0]||0],["MODEL.3D.ROTY",b.rotation?.[1]||0],["MODEL.3D.ROTZ",+R.bodyRotZ(b.type==="extruded",bSide,rot2d,b.rotation?.[2]||0).toFixed(3)],
            ["MODEL.3D.DZ",milText(units(b.dz||0,label))]
          ];
          if(b.type==="extruded")bFields.push(["MODEL.EXTRUDED.MINZ",milText(units(b.minZ||0,label))],["MODEL.EXTRUDED.MAXZ",milText(units(b.maxZ||0,label))]);
          if(b.type==="step"&&stepInfo){
            bFields.push(["MODEL.EMBED",stepInfo.embed?"TRUE":"FALSE"]);
            if(stepInfo.checksum!=null)bFields.push(["MODEL.CHECKSUM",stepInfo.checksum]);
            if(stepInfo.file)bFields.push(["MODEL.NAME",stepInfo.file]);
          }
          const bProps=R.record(bFields).slice(1);
          const flatB=buildContourRecord(12,lb,owner,NONE,rings,null,bProps,false,false,label);
          if(flatB){const bIdx=pushPrim("componentbodies6",flatB);noteGuid("componentbodies6",bIdx,"body/"+item.id+"/"+bIdx);}
          if(hasShapeBodies){
            const shapeB=buildContourRecord(12,lb,owner,NONE,rings,contourB,bProps,true,false,label);
            if(shapeB){const sbIdx=pushPrim("shapebasedcomponentbodies6",shapeB);noteGuid("shapebasedcomponentbodies6",sbIdx,"sbody/"+item.id+"/"+sbIdx);}
          }
        }
      }

      // Emit PrimitiveParameters if present on board and definition has parameters
      if(hasPP&&def.parameters&&typeof def.parameters==="object"){
        const entries=Object.entries(def.parameters).filter(([k,v])=>k&&v!=null);
        if(entries.length){
          newParamHeaders++;
          newParamBlocks.push(R.textBlock(R.record([["PRIMITIVEID","Component"],["ID","Component#"+compIdx],["COUNT",entries.length]])));
          for(const [k,v] of entries)newParamBlocks.push(R.textBlock(R.pcbRecord([["NAME",k],["VALUE",String(v)]])));
          if(entries.flat().some(v=>R.cleanField(v)!==String(v)))(result.notes||=new Set()).add("Line breaks, tabs and other control characters in the parameters of an added part are written as spaces, and | as \u00a6.");
        }
      }
    }

    // Flush Components6
    replacements.set(compPath,R.concatBytes([compSrc,...newCompBlocks]));
    setHeaderCount(streams,replacements,"components6",components.length,components.length+newCompBlocks.length,true);
    // Flush all primitive streams
    for(const [sec,b] of buckets){
      if(!b.chunks.length)continue;
      const p=sec+"/data",cur=replacements.get(p)||streams.get(p)||new Uint8Array(0);
      replacements.set(p,R.concatBytes([cur,...b.chunks]));
      setHeaderCount(streams,replacements,sec,b.origCount,b.count,true);
    }
    if(newModelMeta.length){
      replacements.set("models/data",R.concatBytes([modelSrc,...newModelMeta]));
      setHeaderCount(streams,replacements,"models",modelRows.length,modelRows.length+newModelMeta.length,true);
    }
    if(newGuids.length){
      replacements.set("primitiveguids/data",R.concatBytes([origGuids,...newGuids]));
      setHeaderCount(streams,replacements,"primitiveguids",origGuids.length/24,origGuids.length/24+newGuids.length,true);
    }
    if(newUidInfos.length){
      const origCount=propBlocks(origUidInfo,"uniqueidprimitiveinformation/data").length;
      replacements.set("uniqueidprimitiveinformation/data",R.concatBytes([origUidInfo,...newUidInfos]));
      setHeaderCount(streams,replacements,"uniqueidprimitiveinformation",origCount,origCount+newUidInfos.length,true);
    }
    if(newParamBlocks.length){
      const origHdr=streams.get("primitiveparameters/header");
      const oldCount=origHdr?.length===4?new DataView(origHdr.buffer,origHdr.byteOffset,origHdr.byteLength).getUint32(0,true):0;
      replacements.set("primitiveparameters/data",R.concatBytes([origPP||new Uint8Array(0),...newParamBlocks]));
      setHeaderCount(streams,replacements,"primitiveparameters",oldCount,oldCount+newParamHeaders,true);
    }
    return {replacements,records,changes,appended};
  }
  function plan(streams,edits,context={}){
    const seen=new Set();
    for(const edit of edits){
      const key=edit.before?.sourceRecord,label=describeItem(edit.before);
      if(!key || seen.has(key))fail(label,"Missing or repeated source identity.");
      seen.add(key);
      // A board imported before locks were read compares against a lock-free source, so a lock there cannot be verified.
      if(!context.afterDoc?.sourceLockVersion && (edit.before.locked===true)!==(edit.after?.locked===true))
        fail(label,(edit.after?.locked===true?"Locking":"Unlocking")+" a source object requires editing in Altium.");
    }
    const unionResult=unions(streams,edits,context);
    const partEdits=[],polygonEdits=[],copperEdits=[];
    for(const edit of unionResult.edits){
      if(edit.before.kind==="part")partEdits.push(edit);else if(edit.before.kind==="polygon")polygonEdits.push(edit);else copperEdits.push(edit);
    }
    const afterUnions=new Map(streams);for(const [path,bytes] of unionResult.replacements)afterUnions.set(path,bytes);
    const result=standalone(afterUnions,copperEdits,context.afterDoc?.sourceRecordVersion>0);
    for(const [path,bytes] of unionResult.replacements)if(!result.replacements.has(path))result.replacements.set(path,bytes);
    result.records.unshift(...unionResult.records);result.changes.unshift(...unionResult.changes);
    result.appended=new Map();result.renamed=new Map();result.unions=unionResult.newUnions;
    // Footprint pad edits follow placements; routing, deleted footprints, then newly added footprints go last.
    /** @type {[(streams: Map<string, Uint8Array>, edits: any) => any, any][]} */
    const steps=[
      [polygonLocks,polygonEdits],
      [(combined,list)=>placements(combined,list,context),partEdits],
      [combined=>footprintPads(combined,context,partEdits),null],
      [combined=>pourFill(combined,context),null],
      [combined=>routing(combined,context,streams),null],
      [combined=>deleteFootprints(combined,context,result),null],
      [combined=>addFootprints(combined,context,result),null]
    ];
    for(const [run,list] of steps){
      if(list&&!list.length)continue;
      // A stream can contain both owned artwork and an independently edited track.
      const combined=new Map(streams);for(const [path,bytes] of result.replacements)combined.set(path,bytes);
      const next=run(combined,list);
      for(const [path,bytes] of next.replacements)result.replacements.set(path,bytes);
      result.records.push(...next.records);result.changes.push(...next.changes);
      for(const [k,v] of next.appended||[])result.appended.set(k,v);
      for(const [k,v] of next.renamed||[])result.renamed.set(k,v);
    }
    const lost=result.lostPads=[...copperEdits.map(e=>[e.before,e.after,describeItem(e.after),e.after]),
      ...(context.footprintPadEdits||[]).map(e=>[e.beforePad,e.afterPad,describeItem(e.afterPart)+" pad "+(e.afterPad.number||e.padIndex+1),e.afterPart])]
      .filter(e=>ownLandLost(...e)).map(([,,name,item])=>({name,item}));
    if(lost.length)(result.notes||=new Set()).add("For a pad with a land per layer Altium keeps those lands and no size or shape of the pad itself. The copy has the lands as the project draws them, but not the size or shape set for the pad itself: "+lost.map(p=>p.name).join("; ")+".");
    return result;
  }
  const CANONICAL_PCB_SECTIONS = {
    arcs6: "Arcs6", board6: "Board6", classes6: "Classes6", componentbodies6: "ComponentBodies6",
    components6: "Components6", dimensions6: "Dimensions6", fills6: "Fills6", lettersgeometry: "LettersGeometry",
    models: "Models", nets6: "Nets6", pads6: "Pads6", polygons6: "Polygons6",
    primitiveguids: "PrimitiveGuids", primitiveparameters: "PrimitiveParameters",
    regions6: "Regions6", rules6: "Rules6", shapebasedcomponentbodies6: "ShapeBasedComponentBodies6",
    shapebasedregions6: "ShapeBasedRegions6", texts6: "Texts6", tracks6: "Tracks6",
    uniqueidprimitiveinformation: "UniqueIDPrimitiveInformation", vias6: "Vias6", widestrings6: "WideStrings6"
  };
  const CANONICAL_PCB_LEAVES = {data: "Data", header: "Header"};
  function writeStreams(file, replacements) {
    const existing = new Map(), added = [];
    for (const [k, v] of replacements) {
      if (file.has(k)) existing.set(k, v);
      else added.push([k, v]);
    }
    let out = file.write(existing);
    if (!added.length) return out;
    const CFB = globalThis.CFB;
    if (!CFB?.read || !CFB?.utils?.cfb_add) throw Error("Compound file writer is unavailable for new streams.");
    const cfb = CFB.read(out, {type: "array"});
    const storageByLower = new Map(), fullByLower = new Map();
    for (const fp of cfb.FullPaths || []) {
      const rel = fp.replace(/^Root Entry\//i, "");
      if (!rel) continue;
      if (rel.endsWith("/")) {
        const clean = rel.slice(0, -1);
        storageByLower.set(clean.toLowerCase(), clean);
      } else {
        fullByLower.set(rel.toLowerCase(), rel);
        const parts = rel.split("/");
        for (let d = 1; d < parts.length; d++) {
          const prefix = parts.slice(0, d).join("/");
          if (!storageByLower.has(prefix.toLowerCase())) storageByLower.set(prefix.toLowerCase(), prefix);
        }
      }
    }
    for (const [k, v] of added) {
      const clean = k.replace(/^\/+/, "");
      const existingFull = fullByLower.get(clean.toLowerCase());
      let target;
      if (existingFull) {
        target = "/" + existingFull;
      } else {
        const parts = clean.split("/"), resolved = [];
        for (let idx = 0; idx < parts.length; idx++) {
          const seg = parts[idx], isLeaf = idx === parts.length - 1;
          if (!isLeaf) {
            const lowerPrefix = [...resolved, seg].join("/").toLowerCase();
            if (storageByLower.has(lowerPrefix)) {
              resolved.length = 0;
              resolved.push(...storageByLower.get(lowerPrefix).split("/"));
            } else {
              const canon = idx === 0 ? (CANONICAL_PCB_SECTIONS[seg.toLowerCase()] || seg) : seg;
              resolved.push(canon);
              storageByLower.set(lowerPrefix, resolved.join("/"));
            }
          } else {
            resolved.push(CANONICAL_PCB_LEAVES[seg.toLowerCase()] || seg);
          }
        }
        target = "/" + resolved.join("/");
        fullByLower.set(clean.toLowerCase(), resolved.join("/"));
      }
      CFB.utils.cfb_add(cfb, target, v instanceof Uint8Array ? v : new Uint8Array(v));
    }
    const written = CFB.write(cfb, {type: "array"});
    return written instanceof Uint8Array ? written : new Uint8Array(written);
  }
  return {plan,describeItem,writeStreams,canWritePolygonFills};
})();
