"use strict";
if (!globalThis.AtriumAltiumRecords) { if (typeof importScripts === "function" && !globalThis.AtriumEmbeddedTranslatorScripts) importScripts("../formats/altium-records.js"); else if (typeof require === "function") require("./altium-records.js"); }

// The importer records the original Altium stream and ordinal on each item. Only
// supported coordinates, dimensions and net/layer fields are rewritten. Unknown
// bytes, including version-specific trailing properties, are copied verbatim.
globalThis.AtriumPCBPatch = (() => {
  const UNIT = 0.00000254; // mm per Altium internal coordinate unit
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
  function code(layer){
    if(layer==="Top")return 1;
    if(layer==="Bottom")return 32;
    const m=/^Inner ([1-9]|[12]\d|30)$/.exec(layer);return m?Number(m[1])+1:null;
  }
  // Every record of a primitive stream: its geometry block (a pad's fifth block, after its name and
  // three auxiliary blocks; a text's first, before its string) and where the record ends.
  function primitiveFrames(bytes,type,path){
    const rows=[];
    for(let pos=0;pos<bytes.length;){
      const at=pos;
      if(bytes[pos++]!==type)fail(path,"Unexpected record framing.");
      let geom=blockAt(bytes,pos,path);pos=geom.end;
      if(type===2){for(let n=0;n<4;n++){geom=blockAt(bytes,pos,path);pos=geom.end;}pos=blockAt(bytes,pos,path).end;}
      else if(type===5)pos=blockAt(bytes,pos,path).end;
      rows.push({at,end:pos,geom});
    }
    return rows;
  }
  function frames(source,type,path){
    return primitiveFrames(source,type,path).map(({geom})=>{
      if(geom.size<({1:45,2:60,4:36,5:21}[type]||31))fail(path,"Truncated or unrecognised PCB record.");
      return {pos:geom.start,length:geom.size};
    });
  }
  const types={arcs6:1,pads6:2,vias6:3,tracks6:4,texts6:5,fills6:6,regions6:11,shapebasedregions6:11};
  // The flags byte at offset 1 of every primitive header: bit 2 set means unlocked (AtriumPCB.primitiveLocked).
  function writeLock(bytes,base,locked){bytes[base+1]=locked?bytes[base+1]&~4:bytes[base+1]|4;}
  const yes=s=>/^(true|t|1)$/i.test(s||"");
  function indexes(names){
    const result=new Map();
    names.forEach((name,i)=>result.set(name,result.has(name)?null:i));
    return result;
  }
  function layerIds(data,rows){
    const byLayer=new Map([[1,knownTop],[32,knownBottom]]);
    for(const {pos,length} of rows){
      const old=data.getUint8(pos);
      if(old<1||old>32)continue;
      if(!byLayer.has(old))byLayer.set(old,0);
      const v7=length>=45?data.getUint32(pos+41,true):0;
      if(!v7)continue;
      const previous=byLayer.get(old);
      if(Math.floor(v7/65536)!==0x100||(previous!==0&&previous!==v7))byLayer.set(old,null);
      else byLayer.set(old,v7);
    }
    return byLayer;
  }
  function standalone(streams,edits){
    const replacements=new Map(),changes=[],groups=new Map(),seen=new Set();
    const names=AtriumPCB.netNames(streams),nets=indexes(names);
    let twins;
    function group(path,type,track){
      if(!groups.has(path)){
        const source=streams.get(path);if(!source)fail(path,"Source stream is missing.");
        const rows=frames(source,type,path),bytes=new Uint8Array(source),data=new DataView(bytes.buffer);
        groups.set(path,{source,bytes,data,rows,touched:[],layerIds:track?layerIds(data,rows):null});
      }
      return groups.get(path);
    }
    const touch=(g,index)=>{const {pos,length}=g.rows[index];if(!g.touched.includes(index)&&g.bytes.subarray(pos,pos+length).some((value,n)=>value!==g.source[pos+n]))g.touched.push(index);};
    for(const {before,after} of edits){
      const record=before?.sourceRecord,label=describeItem(before);
      if(!record||after?.sourceRecord!==record||seen.has(record))fail(label,"Missing, repeated or changed source identity.");
      seen.add(record);
      const fields=[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>k!=="id"&&k!=="sourceRecord"&&!same(before[k],after[k]));
      if(!fields.length)continue;
      const match=/^((tracks6|vias6|arcs6|pads6|texts6|fills6|regions6|shapebasedregions6)\/data)#(0|[1-9]\d*)$/.exec(record);
      if(!match)fail(label,"Only existing standalone copper tracks and vias, and standalone arcs, support native changes. Undo this edit, or export as KiCad / Save as Waffle Project.");
      const section=match[2],track=section==="tracks6",arc=section==="arcs6",via=section==="vias6",type=types[section];
      // Every free primitive keeps its lock in its header; only tracks, arcs and vias have editable geometry here.
      const shaped=fields.filter(k=>k!=="locked");
      const line=track&&before.kind==="graphic"&&!before.closed&&!before.fill&&before.points?.length===2;
      const supported=arc?["arc","points","width","net"]:track?(line?["width","net","points"]:["width","net","points","layer"]):via?["x","y","net","diameter","drill"]:[];
      if(shaped.length&&((arc?!["graphic","track"].includes(before.kind):track?(!line&&before.kind!=="track"):before.kind!=="via")||shaped.some(k=>!supported.includes(k))))fail(label,"Unsupported source edit ("+fields.join(", ")+"). Undo this edit, or export as KiCad / Save as Waffle Project.");
      const path=match[1],index=Number(match[3]);
      const g=group(path,type,track),frame=g.rows[index];
      if(!frame)fail(label,"Source record is missing.");
      const {pos,length}=frame, d=g.data;
      const byte=k=>d.getUint8(pos+k),short=k=>d.getUint16(pos+k,true),int=k=>d.getInt32(pos+k,true),u32=k=>d.getUint32(pos+k,true);
      const setInt=(offset,n)=>d.setInt32(pos+offset,n,true);
      const requireSame=(ok)=>{if(!ok)fail(label,"Record fields differ from the source import.");};
      if(fields.includes("locked")){
        requireSame(AtriumPCB.primitiveLocked(g.bytes,pos)===(before.locked===true));
        writeLock(g.bytes,pos,after.locked===true);
        // One region is stored twice, as its tessellation and as its shape: both carry the lock.
        if(type===11){
          twins??=AtriumPCB.regionTwins(streams);
          const flat=section==="regions6",pair=twins?.find(t=>(flat?t.flat:t.shape)===index);
          if(!pair)fail(label,"The paired region records are ambiguous.");
          const other=flat?pair.shape:pair.flat;
          if(other!=null){
            const t=group(flat?"shapebasedregions6/data":"regions6/data",11,false),at=t.rows[other]?.pos;
            if(at==null||AtriumPCB.primitiveLocked(t.bytes,at)!==(before.locked===true))fail(label,"The paired region records differ in their lock.");
            writeLock(t.bytes,at,after.locked===true);touch(t,other);
          }
        }
      }
      if(shaped.length){
      if(short(7)!==NONE||short(5)!==NONE)fail(label,"Owned or polygon-generated copper requires editing in Altium. Undo this edit, or export as KiCad / Save as Waffle Project.");
      if(track&&((byte(1)&2)!==0||(byte(2)&2)!==0||(length>=40&&u32(36)!==0)))fail(label,"Polygon, keepout and union tracks require editing in Altium. Undo this edit, or export as KiCad / Save as Waffle Project.");
      const oldNet=short(3);requireSame(before.net===(oldNet===NONE?"":names[oldNet]||"Net "+oldNet));
      if(arc){
        const s=Atrium.pathArc(before),g=Atrium.pathArc(after);
        if(!s||!g||!g.ccw)fail(label,"A native Altium arc needs one counter-clockwise circular path.");
        // At 45 (u16) a polygon outline's arc keeps its sub-polygon index; an arc's union word is the u32 at 48.
        if(![56,60].includes(length)||(byte(1)&2)||short(45)!==0||u32(48)!==0)fail(label,"This arc has an unsupported layout or belongs to a polygon or union.");
        const signedRadius=int(21),shift=signedRadius<0?180:0;
        const angle=k=>d.getFloat64(pos+k,true)+shift;
        requireSame(s.ccw && units(s.c[0],label)===int(13) && units(-s.c[1],label)===int(17) &&
          units(s.r,label,true)===Math.abs(signedRadius) && units(before.width,label)===int(41) &&
          (s.start===angle(25)||s.start===Atrium.projectNumber(angle(25))) && (s.end===angle(33)||s.end===Atrium.projectNumber(angle(33))));
        if(fields.includes("arc")){
          setInt(13,units(g.c[0],label));setInt(17,units(-g.c[1],label));
          setInt(21,(signedRadius<0?-1:1)*units(g.r,label,true));
          d.setFloat64(pos+25,g.start-shift,true);d.setFloat64(pos+33,g.end-shift,true);
        }
        if(fields.includes("width"))setInt(41,units(after.width,label,true));
      }else if(track){
        if(!Array.isArray(after.points)||after.points.length!==2||after.points.some(p=>!Array.isArray(p)||p.length!==2))fail(label,"A native track must have exactly two endpoints.");
        requireSame(Array.isArray(before.points)&&before.points.length===2&&(line||code(before.layer)===byte(0))&&units(before.width,label,true)===int(29));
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
          const next=code(after.layer),old=byte(0),extended=length>=45&&u32(41);
          if(!next||(!g.layerIds.has(next)&&![1,32].includes(next)))fail(label,"The target copper layer has no source mapping.");
          if(length>36&&length<45)fail(label,"This track uses an unfamiliar extended layer record.");
          if(extended){
            if(g.layerIds.get(old)!==extended||!g.layerIds.get(next))fail(label,"The extended copper layer mapping is ambiguous.");
            d.setUint32(pos+41,g.layerIds.get(next),true);
          }
          d.setUint8(pos,next);
        }
      }else{
        requireSame(units(before.x,label)===int(13)&&units(-before.y,label)===int(17)&&units(before.diameter,label,true)===int(21)&&units(before.drill,label,true)===int(25));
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
      replacements.set(path,group.bytes);
      for(const index of group.touched.sort((a,b)=>a-b))records.push(path+"#"+index);
    }
    return {records,replacements,changes};
  }
  // A placement consists of an ASCII property record and separate primitives in
  // absolute board coordinates. The binary owner is a component index, never a
  // designator. Refuse an unfamiliar primitive layout before emitting a copy.
  /** @type {Map<string, [number, number[], number[]]>} */
  const sections=new Map([
    ["arcs6",[1,[56,60],[13]]],["pads6",[2,[180,185,202],[13]]],
    ["vias6",[3,[316],[13]]],["tracks6",[4,[49],[13,21]]],
    ["texts6",[5,[240,252],[13]]],["fills6",[6,[50],[13,21]]],
    ["texts",[5,[],[]]],["regions6",[11,[],[]]],["shapebasedregions6",[11,[],[]]],
    ["boardregions",[11,[],[]]],["componentbodies6",[12,[],[]]],["shapebasedcomponentbodies6",[12,[],[]]]
  ]);
  const ancillary=new Set(("board6|components6|nets6|rules6|classes6|signalclasses|differentialpairs6|boardoutline|" +
    "connections6|fileversioninfo|layerkindmapping|models|modelsembedded|widestrings6|" +
    "advanced placer options6|constraintmanager|design rule checker options6|pin swap options6|" +
    "primitiveparameters|primitiveguids|uniqueidprimitiveinformation|extendedprimitiveinformation|" +
    "padvialibrary|padvialibrarycache|unionnames|unionfeatures|smartunions|simbeorcachesection|drillmanager|" +
    "embeddedfonts6|lettersgeometry|waivedviolations").split("|"));
  function blockAt(bytes,pos,path){
    try{
      const found=AtriumAltiumRecords.frame(bytes,pos,4,["Truncated PCB subrecord length.","Truncated PCB subrecord."]);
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
  function lockProp(raw,before,after,path){
    if(yes(prop(raw,"LOCKED",path))!==(before.locked===true))fail(path,"Record fields differ from the source import.");
    return setProp(raw,"LOCKED",after.locked===true?"TRUE":"FALSE",path);
  }
  const changed=(before,after)=>[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>k!=="id"&&!same(before[k],after[k]));
  // Polygons6 keeps each polygon's lock in its property record.
  function polygonLocks(streams,edits){
    const path="polygons6/data",source=streams.get(path),changes=[],records=[],replacements=new Map();
    if(!source)fail(path,"The Polygons6 stream is missing.");
    const rows=propBlocks(source,path);
    for(const {before,after} of edits){
      const id=before.sourceRecord,label=describeItem(before),m=/^polygons6\/data#(0|[1-9]\d*)$/.exec(id);
      if(!m||after.sourceRecord!==id||!rows[+m[1]])fail(label,"Source polygon is missing.");
      const fields=changed(before,after);
      if(fields.some(f=>f!=="locked"))fail(label,"Only the lock of a source polygon can be written to this Altium source format. Undo this edit, or export as KiCad / Save as Waffle Project.");
      if(!fields.length)continue;
      const r=rows[+m[1]];r.output=lockProp(r.raw,before,after,label);
      changes.push({record:id,object:label,field:"locked",before:before.locked,after:after.locked});records.push(id);
    }
    if(records.length)replacements.set(path,writeProps(source,rows));
    return {replacements,records,changes};
  }
  // A footprint's placement change as a map of its board coordinates (ticks): from the old origin to
  // the new one, turned by q quarter turns counter-clockwise (Altium's Y is up). A quarter turn maps
  // the integer tick grid onto itself, so no coordinate is rounded. Angles turn by 90q degrees.
  function placementMove(o,n,q,id,label){
    const dx=n[0]-o[0],dy=n[1]-o[1];
    const point=(x,y)=>{
      if(!q)return [x+dx,y+dy];
      let u=x-o[0],v=y-o[1];
      for(let k=0;k<q;k++)[u,v]=[-v,u];
      return [n[0]+u,n[1]+v];
    };
    const turn=a=>q?((a+90*q)%360+360)%360:a;
    return {id,label,q,dx,dy,point,turn};
  }
  const inRange=(v,key)=>{if(!Number.isInteger(v)||v< -2147483648||v>2147483647)fail(key,"Moving this footprint would exceed PCB coordinate limits.");return v;};
  function moveInts(view,at,move,key){
    const [x,y]=move.point(view.getInt32(at,true),view.getInt32(at+4,true));
    view.setInt32(at,inRange(x,key),true);view.setInt32(at+4,inRange(y,key),true);
  }
  function moveDoubles(view,at,move){
    const [x,y]=move.point(view.getFloat64(at,true),view.getFloat64(at+8,true));
    view.setFloat64(at,x,true);view.setFloat64(at+8,y,true);
  }
  const turnAt=(view,at,move)=>{if(move.q)view.setFloat64(at,move.turn(view.getFloat64(at,true)),true);};
  // An arc's start turns; its end keeps its exact sweep from the start (a full circle stays 360 degrees).
  const turnArc=(view,start,end,move)=>{
    if(!move.q)return;
    const a=view.getFloat64(start,true),b=view.getFloat64(end,true),next=move.turn(a);
    view.setFloat64(start,next,true);view.setFloat64(end,next+(b-a),true);
  };
  // A region or 3D body: a 22-byte header (hole count at 14, property length at 18), its properties,
  // then its contour. A shape-based stream stores the outer contour as 37-byte edges (integer vertex
  // at 1, integer arc centre at 9 when the edge is an arc); holes, and every contour of a flat stream,
  // are counted pairs of doubles (AtriumPCB.regionGeometry).
  function moveContour(view,geom,propEnd,extended,move,key){
    const end=geom.end,holes=view.getUint16(geom.start+14,true);let c=propEnd;
    const count=(stride,closure)=>{
      if(c+4>end)fail(key,"Truncated contour.");
      const n=view.getUint32(c,true);c+=4;
      if(n<1||c+(n+closure)*stride>end)fail(key,"Invalid contour vertex count.");
      return n;
    };
    if(extended){
      const n=count(37,1);
      for(let i=0;i<=n;i++,c+=37){
        const kind=view.getUint8(c);
        if(kind>1)fail(key,"Unknown shape-based contour edge.");
        // An arc edge: its centre at 9, radius at 17, start and end angles at 21 and 29.
        moveInts(view,c+1,move,key);if(kind===1){moveInts(view,c+9,move,key);turnArc(view,c+21,c+29,move);}
      }
    }
    for(let r=extended?1:0;r<=holes;r++){const n=count(16,0);for(let i=0;i<n;i++,c+=16)moveDoubles(view,c,move);}
    if(c!==end)fail(key,"Invalid contour length.");
  }
  // A 3D body also places its model in board coordinates (MODEL.2D.X and Y, in mil).
  // A turn adds to MODEL.2D.ROTATION, the body's turn in the board plane: the reader adds it to the part's own
  // angle, so the reopened body keeps its pose on the part. (Altium's own rotate adds to MODEL.3D.ROTZ, which the
  // reader keeps as the model's fixed rotation; about the board normal the two are the same turn.)
  function moveBodyProps(raw,move,key){
    let output=raw;
    const field=name=>new RegExp("(^|\\|)("+name.replace(/\./g,"\\.")+"=)[^|\\x00]*","i");
    const at=["MODEL.2D.X","MODEL.2D.Y"].map(name=>{
      const text=prop(raw,name.replace(/\./g,"\\."),key),n=ticks(text,key);
      if(milText(n)!==text.trim())fail(key,"The 3D body placement uses an unfamiliar number format.");
      return n;
    });
    const [x,y]=move.point(at[0],at[1]);
    output=output.replace(field("MODEL.2D.X"),(_,p,k)=>p+k+milText(inRange(x,key))).replace(field("MODEL.2D.Y"),(_,p,k)=>p+k+milText(inRange(y,key)));
    if(move.q){
      const text=prop(raw,"MODEL\\.2D\\.ROTATION",key);
      if(!/^-?\d+\.\d{3}$/.test(text||""))fail(key,"The 3D body rotation uses an unfamiliar number format.");
      if(prop(raw,"TEXTURE",key))fail(key,"A textured 3D body requires turning in Altium.");
      output=output.replace(field("MODEL.2D.ROTATION"),(_,p,k)=>p+k+move.turn(Number(text)).toFixed(3));
    }
    for(const name of ["TEXTURECENTERX","TEXTURECENTERY"]){
      const text=prop(raw,name,key);
      if(text!==undefined&&ticks(text,key)!==0)fail(key,"A 3D body with a texture centre requires editing in Altium.");
    }
    return output;
  }
  // Components6 ROTATION in Delphi's float text, " 1.80000000000000E+0002".
  function delphiFloat(v){
    if(v===0)return " 0.00000000000000E+0000";
    let e=Math.floor(Math.log10(Math.abs(v))),m=(Math.abs(v)/10**e).toFixed(14);
    if(m.startsWith("10")){e++;m=(Math.abs(v)/10**e).toFixed(14);}
    return (v<0?"-":" ")+m+"E"+(e<0?"-":"+")+String(Math.abs(e)).padStart(4,"0");
  }
  const sameAngle=(a,b)=>Math.abs(((a-b)%360+540)%360-180)<1e-9;
  function placements(streams,edits){
    const path="components6/data",source=streams.get(path);
    if(!source)fail(path,"The supported Components6 placement stream is missing.");
    const components=propBlocks(source,path),byOwner=new Set(),moves=new Map(),changes=[],records=[],replacements=new Map();
    const ownerAt=components.map(({raw},index)=>{
      const id=prop(raw,"ID",path),owner=id===undefined?index:Number(id);
      if(id!==undefined && !/^\d+$/.test(id) || !Number.isInteger(owner)||owner<0||owner>=NONE||byOwner.has(owner))fail(path,"Component ownership is ambiguous.");
      byOwner.add(owner);return owner;
    });
    for(const {before,after} of edits){
      const id=before.sourceRecord,label=describeItem(before),m=/^components6\/data#(0|[1-9]\d*)$/.exec(id);
      if(!m || after.sourceRecord!==id || !components[+m[1]])fail(label,"Source component is missing.");
      const index=Number(m[1]),owner=ownerAt[index],r=components[index];
      const fields=changed(before,after);
      if(before.kind!=="part" || fields.some(f=>f!=="x"&&f!=="y"&&f!=="locked"&&f!=="angle"))fail(label,"Only X/Y translation and quarter turns of an existing footprint are supported. Undo this edit ("+fields.join(", ")+"), or export as KiCad / Save as Waffle Project.");
      if(!fields.length)continue;
      let output=r.raw;
      if(fields.includes("locked"))output=lockProp(output,before,after,label);
      for(const field of fields)changes.push({record:id,object:label,field,before:before[field],after:after[field]});
      if(fields.includes("x")||fields.includes("y")||fields.includes("angle")){
        // The lock is the user's to override (the editor asks first); a union moves as one in Altium.
        if(Number(prop(r.raw,"UNIONINDEX",label)||0)!==0 || Number(prop(r.raw,"GROUPNUM",label)||0)!==0)
          fail(label,"Grouped footprints require editing in Altium. Undo this move, or export as KiCad / Save as Waffle Project.");
        const oldX=ticks(prop(r.raw,"X",label),label),oldY=ticks(prop(r.raw,"Y",label),label);
        if(units(before.x,label)!==oldX || units(-before.y,label)!==oldY)fail(label,"Component coordinates differ from the source.");
        const x=units(after.x,label),y=units(-after.y,label);
        const coords={X:x,Y:y};
        for(const key of ["X","Y"]){
          if(coords[key]===(key==="X"?oldX:oldY))continue;
          output=output.replace(new RegExp("(^|\\|)("+key+"=)[^|\\x00]*","i"),(_,p,k)=>p+k+milText(coords[key]));
        }
        // Waffle's angle is clockwise (its Y is down): ROTATION is its negative.
        let q=0;
        if(fields.includes("angle")){
          const text=prop(r.raw,"ROTATION",label),old=Number(text);
          if(!Number.isFinite(old)||delphiFloat(old)!==text)fail(label,"The source rotation uses an unfamiliar number format.");
          if(!sameAngle(-old,before.angle||0))fail(label,"Component rotation differs from the source.");
          const turn=((-(after.angle||0)-old)%360+360)%360;
          q=Math.round(turn/90)%4;
          if(!Number.isFinite(turn)||!sameAngle(turn,90*q))
            fail(label,"A turn of "+Math.round(turn*1000)/1000+"° puts this footprint's records between Altium's 2.54 nm coordinates; only quarter turns can be written exactly. Undo this rotation, or export as KiCad / Save as Waffle Project.");
          output=setProp(output,"ROTATION",delphiFloat(((old+90*q)%360+360)%360),label);
        }
        if(oldX!==x||oldY!==y||q)moves.set(owner,placementMove([oldX,oldY],[x,y],q,id,label));
      }
      if(output!==r.raw){r.output=output;records.push(id);}
    }
    if(!records.length)return {replacements,records,changes};
    for(const [stream,bytes] of moves.size?streams:[]){
      if(!bytes.length || !/^[^/]+\/data$/.test(stream))continue;
      const section=stream.split("/")[0],layout=sections.get(section);
      // Cached DRC and ratsnest results are retained, like standalone copper edits.
      if(ancillary.has(section) || /^t.+viola(?:tion)?/.test(section))continue;
      if(section==="polygons6" || section==="embeddedboards6"){
        for(const r of propBlocks(bytes,stream)){
          const owned=prop(r.raw,"COMPONENT",stream);
          if(owned!==undefined && moves.has(Number(owned)))fail(moves.get(Number(owned)).label,"A footprint owns an unsupported "+section+" record. Move this placement in Altium, or export as KiCad / Save as Waffle Project.");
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
          if(comp!==undefined && moves.has(Number(comp)))fail(moves.get(Number(comp)).label,"A dimension references this footprint. Move this placement in Altium, or export as KiCad / Save as Waffle Project.");
          for(const ref of refs){
            const owner=ownerOf(ref.section,ref.index);
            if(owner!==undefined && moves.has(owner))fail(moves.get(owner).label,"A dimension references a primitive of this footprint. Move this placement in Altium, or export as KiCad / Save as Waffle Project.");
          }
        }
        continue;
      }
      if(!layout)fail(stream,"This PCB section has no known placement ownership layout.");
      const [type,sizes,coordinateOffsets]=layout,contour=type===11||type===12,extended=section.startsWith("shapebased");
      const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      let written=null,output=null,entry=0;const rebuilt=new Map();
      for(const {at,end,geom} of primitiveFrames(bytes,type,stream)){
        const key=stream+"#"+entry++;
        if(geom.size<9)fail(stream,"Missing footprint owner in primitive record.");
        const owner=data.getUint16(geom.start+7,true),move=moves.get(owner);if(!move)continue;
        if(contour?geom.size<22||!["regions6","shapebasedregions6","componentbodies6","shapebasedcomponentbodies6"].includes(section):!coordinateOffsets.length || !sizes.includes(geom.size))
          fail(move.label,"The footprint owns an unsupported "+key+" record. Move this placement in Altium, or export as KiCad / Save as Waffle Project.");
        if(data.getUint16(geom.start+5,true)!==NONE)fail(move.label,"Polygon-owned footprint geometry ("+key+") cannot be translated. Undo moving this footprint, or export as KiCad / Save as Waffle Project.");
        if(!written){written=new Uint8Array(bytes);output=new DataView(written.buffer);}
        if(contour){
          const propEnd=geom.start+22+data.getUint32(geom.start+18,true);
          if(propEnd>geom.end)fail(key,"Truncated record properties.");
          moveContour(output,geom,propEnd,extended,move,key);
          if(type===12){
            const raw=rawString(bytes.subarray(geom.start+22,propEnd)),props=moveBodyProps(raw,move,key);
            if(props!==raw){
              if(geom.end!==end)fail(key,"Unfamiliar 3D body record layout.");
              // The record grows or shrinks with its property text.
              const size=geom.size-raw.length+props.length,record=new Uint8Array(1+4+size),v=new DataView(record.buffer);
              record[0]=type;v.setUint32(1,size,true);record[4]=bytes[at+4];
              record.set(written.subarray(geom.start,geom.start+22),5);v.setUint32(5+18,props.length,true);
              for(let i=0;i<props.length;i++)record[5+22+i]=props.charCodeAt(i);
              record.set(written.subarray(propEnd,geom.end),5+22+props.length);
              if(size>0xffffff)fail(key,"The 3D body record is too large.");
              rebuilt.set(at,{end,record});
            }
          }
        }else{
          const offsets=type===5 && geom.size>=252 && bytes[geom.start+240] ? [...coordinateOffsets,244] : coordinateOffsets;
          if(type===6&&move.q){
            // A fill is a rectangle between two corners, turned about its centre (at 29): turn the centre and the angle.
            // When a quarter turn pairs opposite-parity tick extents, swap the unrotated half-extents instead of adding 90° so corners stay exact integers.
            const g=geom.start,c=[0,4].map(k=>(data.getInt32(g+13+k,true)+data.getInt32(g+21+k,true))/2),h=[0,4].map(k=>(data.getInt32(g+21+k,true)-data.getInt32(g+13+k,true))/2);
            const [cx,cy]=move.point(c[0],c[1]),swap=(move.q&1)&&(!Number.isInteger(cx-h[0])||!Number.isInteger(cy-h[1]));
            const [hx,hy]=swap?[Math.abs(h[1]),Math.abs(h[0])]:h;
            for(const [at,v] of [[13,cx-hx],[17,cy-hy],[21,cx+hx],[25,cy+hy]])output.setInt32(g+at,inRange(v,key),true);
            if(!swap)turnAt(output,g+29,move);
          }else for(const offset of offsets)moveInts(output,geom.start+offset,move,key);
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
  // nearest integer tick (the last repeats the first) and the holes are the same doubles. Both records
  // share one header and one property record. A refilled polygon's islands are the pour engine's
  // (AtriumPolygonPour.outputCopper, passed in context.fill), written over its first stored island's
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
      const [x,y]=ring[i%ring.length],X=Math.round(x),Y=Math.round(y);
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
      const header=streams.get(path.replace(/\/data$/,"/header"));
      if(header?.length===4){
        const out=new Uint8Array(header),v=new DataView(out.buffer);
        if(v.getUint32(0,true)!==rows.length)fail(path.replace(/\/data$/,"/header"),"The record count differs from the stream.");
        v.setUint32(0,pieces.length,true);replacements.set(path.replace(/\/data$/,"/header"),out);
      }
      const gone=new Set(rows.map((_,i)=>i).filter(i=>!map.has(i)));
      if(gone.size){
        if(k===0)checkIndexStreams(streams,"regions");
        renumber(streams,replacements,k===0?"regions6":"shapebasedregions6",map,gone);
      }
    });
    for(const f of fill){
      const poly=(context.afterDoc||context.beforeDoc)?.items?.find(i=>i.id===f.polygon||i.sourceRecord==="polygons6/data#"+f.index);
      changes.push({record:"polygons6/data#"+f.index,object:poly?describeItem(poly):"Copper polygon",field:"fill",before:"stored",after:f.regions.length+" island(s)"});
    }
    return {replacements,records,changes,renamed};
  }

  // ------------------------------------------------------------------ added and removed routing
  // A new track, arc or via is a copy of a free source record whose every other modelled field equals
  // the new object's, with its own points, width, net, size and lock written by the edit code above, so
  // no byte comes from anywhere but the source. It is appended to its stream; a removed record leaves it,
  // and the records after it, and every index that names them, move down by one.
  const routed={track:"tracks6",via:"vias6",arc:"arcs6"};
  const routeFields={tracks6:["points","width","net","locked"],arcs6:["arc","points","width","net","locked"],vias6:["x","y","diameter","drill","net","locked"]};
  // What references a primitive by its index in a stream, by stream: Altium's object name and record fields.
  const objectNames={tracks6:"Track",arcs6:"Arc",vias6:"Via",regions6:"Region"},guidCodes={tracks6:0x1004,arcs6:0x0d01,vias6:0x0f03,regions6:0x1359,shapebasedregions6:0x1459};
  // Non-empty streams that name no track, arc or via by index (classes and rules name nets and classes).
  const indexFree=new Set(("board6|nets6|components6|polygons6|rules6|classes6|signalclasses|differentialpairs6|pads6|texts6|texts|fills6|regions6|" +
    "shapebasedregions6|componentbodies6|shapebasedcomponentbodies6|boardregions|models|modelsnoembed|textures|fileversioninfo|unionnames|unionfeatures|smartunions|" +
    "advanced placer options6|design rule checker options6|pin swap options6|padvialibrary|padvialibrarycache|padvialibrarylinks|" +
    "primitiveparameters|uniqueidprimitiveinformation|widestrings6|embeddedfonts6|lettersgeometry|layerkindmapping|constraintmanager|tracks6|arcs6|vias6|" +
    "waivedviolations|extendedprimitiveinformation|primitiveguids").split("|"));
  const dimRefSections={1:"arcs6",2:"pads6",3:"vias6",4:"tracks6",5:"texts6",6:"fills6",11:"regions6",12:"componentbodies6"};
  function dimensionRecords(bytes,path){
    const dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength), out=[];
    for(let pos=0;pos<bytes.length;){
      if(pos+6>bytes.length)fail(path,"Truncated dimension subrecord.");
      const len=dv.getUint32(pos+2,true);
      if(pos+6+len>bytes.length)fail(path,"Truncated dimension subrecord.");
      const raw=rawString(bytes.subarray(pos+6,pos+6+len)), refs=[];
      const count=Number(prop(raw,"REFERENCES_COUNT",path)||0);
      for(let i=0;i<count;i++){
        const objId=Number(prop(raw,"REFERENCE"+i+"OBJECTID",path)??-1);
        const prim=Number(prop(raw,"REFERENCE"+i+"PRIM",path)??-1);
        if(objId>=0 && prim>=0){
          const sec=dimRefSections[objId];
          if(!sec)fail(path,"Unsupported dimension reference object type ("+objId+").");
          refs.push({section:sec,index:prim});
        }
      }
      out.push({raw,refs});
      pos+=6+len;
    }
    return out;
  }
  // The stream a new object belongs in: a via, an arc (copper or not), or a straight copper or drawn track.
  function checkIndexStreams(streams,what){
    const streamKey=k=>k.split("/")[0];
    const renumbered=what==="regions"?new Set(["regions6","shapebasedregions6"]):new Set(["tracks6","arcs6","vias6"]);
    for(const [stream,bytes] of streams){
      if(!/\/data$/.test(stream)||!bytes.length)continue;
      if(stream==="dimensions6/data"){
        for(const {refs} of dimensionRecords(bytes,stream))if(refs.some(r=>renumbered.has(r.section)))
          fail(stream,"This dimension references a primitive by index, so "+what+" cannot be renumbered here.");
        continue;
      }
      if(!indexFree.has(streamKey(stream))&&!ancillary.has(streamKey(stream))&&!/^t.+viola(?:tion)?/.test(streamKey(stream)))
        fail(stream,"This stream may name primitives by their index, so "+what+" cannot be renumbered here.");
    }
  }
  const kindOf=item=>item.kind==="via"?"vias6":item.arc?.kind==="arc"&&(item.kind==="track"||item.kind==="graphic")?"arcs6":
    item.kind==="track"||item.kind==="graphic"&&!item.closed&&!item.fill&&item.points?.length===2?"tracks6":null;
  function routing(streams,context,original=streams){
    const additions=context.additions||[],removals=context.removals||[];
    const replacements=new Map(),records=[],changes=[],appended=new Map(),renamed=new Map();
    if(!additions.length&&!removals.length)return {replacements,records,changes,appended,renamed};
    const removed=new Map(),added=new Map();
    for(const item of removals){
      const m=/^((tracks6|vias6|arcs6)\/data)#(0|[1-9]\d*)$/.exec(item.sourceRecord||"");
      if(!m||kindOf(item)!==m[2]||item.sourcePour!=null)
        fail(describeItem(item),"Source objects have been added or removed without a matching record. Removed objects cannot be written to this native format. Undo the removal, or export as KiCad / Save as Waffle Project.");
      if(!removed.has(m[2]))removed.set(m[2],new Set());
      removed.get(m[2]).add(Number(m[3]));
    }
    for(const item of additions){
      const section=kindOf(item),label=describeItem(item);
      if(!section)fail(label,"The document contains a new or unlinked "+item.kind+". Added objects require KiCad or Waffle export.");
      if(item.unionId)fail(label,"Adding a source object to a union requires editing in Altium. Remove it from the union, or export as KiCad / Save as Waffle Project.");
      if(!context.afterDoc?.sourceLockVersion&&item.locked===true)fail(label,"Locking a source object requires editing in Altium. Unlock it, or export as KiCad / Save as Waffle Project.");
      if(!added.has(section))added.set(section,[]);
      added.get(section).push(item);
    }
    if(additions.length||removals.length)checkIndexStreams(streams,"tracks, arcs and vias");
    if(context.afterDoc?.sourceDrillDrawing&&(added.has("vias6")||removed.has("vias6"))){
      const firstVia=added.get("vias6")?.[0]||removals.find(i=>kindOf(i)==="vias6");
      fail(describeItem(firstVia),"The board's drill drawing lists its vias by index. Add or remove vias in Altium, or export as KiCad / Save as Waffle Project.");
    }
    const guids=streams.get("primitiveguids/data");
    const before=context.beforeDoc?.items||[];
    for(const section of new Set([...removed.keys(),...added.keys()])){
      const path=section+"/data",type={tracks6:4,arcs6:1,vias6:3}[section],source=streams.get(path)||new Uint8Array(0);
      const rows=primitiveFrames(source,type,path),gone=removed.get(section)||new Set(),fresh=added.get(section)||[];
      if(fresh.length&&guids?.length)for(let p=0;p+24<=guids.length;p+=24)if(new DataView(guids.buffer,guids.byteOffset).getUint32(p,true)===guidCodes[section])
        fail(describeItem(fresh[0]),"This board gives every "+objectNames[section].toLowerCase()+" a primitive GUID. Add it in Altium, or export as KiCad / Save as Waffle Project.");
      const unionAt={tracks6:36,arcs6:48}[section];
      for(const index of gone){
        const item=removals.find(i=>i.sourceRecord===path+"#"+index),label=item?describeItem(item):path+"#"+index;
        if(!rows[index])fail(label,"Source record is missing.");
        // A union lists its members (UnionNames, SmartUnions): a track's union word is at 36, an arc's at 48.
        const g=rows[index].geom,v=new DataView(source.buffer,source.byteOffset,source.byteLength);
        if(v.getUint16(g.start+7,true)!==NONE||v.getUint16(g.start+5,true)!==NONE)fail(label,"Owned or polygon-generated copper requires editing in Altium. Undo the removal, or export as KiCad / Save as Waffle Project.");
        if(unionAt!=null&&g.size>=unionAt+4&&v.getUint32(g.start+unionAt,true)!==0)fail(label,"Removing a member of an Altium union requires editing in Altium. Undo the removal, or export as KiCad / Save as Waffle Project.");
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
        if(!context.afterDoc?.sourceLockVersion&&AtriumPCB.primitiveLocked(origBytes,geom.start))return false;
        return row;
      };
      for(const item of fresh){
        const fields=routeFields[section],skip=new Set(["id","sourceRecord",...fields]),label=describeItem(item);
        const template=before.find(s=>kindOf(s)===section&&s.sourceRecord?.startsWith(path+"#")&&s.sourcePour==null&&freeRecord(s)&&
          same(Object.fromEntries(Object.entries(s).filter(([k])=>!skip.has(k))),Object.fromEntries(Object.entries(item).filter(([k])=>!skip.has(k)))));
        const unknown=Object.keys(item).filter(k=>!skip.has(k)&&!Object.hasOwn(template||{},k));
        if(!template||unknown.length)fail(label,"No free source "+objectNames[section].toLowerCase()+" matches the new one's "+(unknown.length?unknown.join(", "):"layer and settings")+", so it cannot be written exactly. Undo this addition, or export as KiCad / Save as Waffle Project.");
        // The template is read from the original file, before any edit of this save.
        const row=freeRecord(template);
        if(!row||!origBytes)fail(label,"The matching source record is missing.");
        // Write the new object's own fields over a lone copy of the template, through the edit code.
        const single=new Map(streams);single.set(path,origBytes.slice(row.at,row.end));
        const key=path+"#0",edit=standalone(single,[{before:{...template,sourceRecord:key},after:{...item,sourceRecord:key}}]);
        const record=edit.replacements.get(path)||single.get(path),index=pieces.length;
        pieces.push(record);
        appended.set(item.id,path+"#"+index);records.push(path+"#"+index);
        changes.push({record:path+"#"+index,object:label,field:"Added "+item.kind,before:"—",after:item.points||[item.x,item?.y]});
      }
      const joined=new Uint8Array(pieces.reduce((n,p)=>n+p.length,0));let k=0;for(const p of pieces){joined.set(p,k);k+=p.length;}
      replacements.set(path,joined);
      const header=streams.get(section+"/header");
      if(header?.length===4){
        const out=new Uint8Array(header),v=new DataView(out.buffer);
        if(v.getUint32(0,true)!==rows.length)fail(section+"/header","The record count differs from the stream.");
        v.setUint32(0,pieces.length,true);replacements.set(section+"/header",out);
      }
      if(gone.size)renumber(streams,replacements,section,map,gone);
    }
    return {replacements,records,changes,appended,renamed};
  }
  // Indexes into a stream that lost records: drop what named a removed record, renumber the rest.
  function renumber(streams,replacements,section,map,gone){
    const name=objectNames[section],current=path=>replacements.get(path)||streams.get(path);
    /** @type {[string, [string, string][]][]} */
    const named=[["extendedprimitiveinformation/data",[["PRIMITIVEOBJECTID","PRIMITIVEINDEX"]]],
      ["uniqueidprimitiveinformation/data",[["PRIMITIVEOBJECTID","PRIMITIVEINDEX"]]],
      ["waivedviolations/data",[["PRIM1KIND","PRIM1INDEX"],["PRIM2KIND","PRIM2INDEX"]]]];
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
        const headerPath=path.replace(/\/data$/,"/header"),header=current(headerPath);
        if(header?.length===4&&rows.length!==keep.length){
          const out=new Uint8Array(header),v=new DataView(out.buffer);
          if(v.getUint32(0,true)===rows.length){v.setUint32(0,keep.length,true);replacements.set(headerPath,out);}
        }
      }
    }
    const guids=current("primitiveguids/data");
    if(guids?.length){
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
        const header=current("primitiveguids/header");
        if(header?.length===4&&out.length*24!==guids.length){
          const h=new Uint8Array(header),hv=new DataView(h.buffer);
          if(hv.getUint32(0,true)!==guids.length/24)fail("primitiveguids/header","The record count differs from the stream.");
          hv.setUint32(0,out.length,true);replacements.set("primitiveguids/header",h);
        }
      }
    }
  }
  function plan(streams,edits,context={}){
    const partEdits=[],polygonEdits=[],copperEdits=[],seen=new Set();
    for(const edit of edits){
      const key=edit.before?.sourceRecord,label=describeItem(edit.before);
      if(!key || seen.has(key))fail(label,"Missing or repeated source identity.");
      seen.add(key);
      // A board imported before locks were read compares against a lock-free source, so a lock there cannot be verified.
      if(!context.afterDoc?.sourceLockVersion && (edit.before.locked===true)!==(edit.after?.locked===true))
        fail(label,(edit.after?.locked===true?"Locking":"Unlocking")+" a source object requires editing in Altium.");
      // Union membership too (the union words, UNIONINDEX and UnionNames): a union made, broken or changed is refused.
      {
        const was=edit.before.unionId??null,now=edit.after?.unionId??null;
        if(was!==now)fail(label,(was==null?"Adding a source object to a union":now==null?"Removing a source object from its union":"Moving a source object to another union")+" requires editing in Altium.");
      }
      if(edit.before.kind==="part")partEdits.push(edit);else if(edit.before.kind==="polygon")polygonEdits.push(edit);else copperEdits.push(edit);
    }
    const result=standalone(streams,copperEdits);
    result.appended=new Map();result.renamed=new Map();
    // Routing goes last: it appends to and removes from streams the edits above have already patched.
    /** @type {[(streams: Map<string, Uint8Array>, edits: any) => any, any][]} */
    const steps=[[polygonLocks,polygonEdits],[placements,partEdits],[combined=>pourFill(combined,context),null],[combined=>routing(combined,context,streams),null]];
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
    return result;
  }
  return {plan,describeItem};
})();
