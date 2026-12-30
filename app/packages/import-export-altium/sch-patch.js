"use strict";
if (!globalThis.WaffleAltiumRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/altium-records.js"); else if (typeof require === "function") require("../../shared/parsers/altium-records.js"); }
if (!globalThis.WaffleAltiumNetCase) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("net-case.js"); else if (typeof require === "function") require("./net-case.js"); }

// SchDoc records are length-prefixed. Treat the payload as bytes, including its
// original field casing, repeated separators, encodings and trailing NULs.
globalThis.WaffleSchPatch = (() => {
  const R=WaffleAltiumRecords, utf8=new TextDecoder(), encoder=new TextEncoder();
  const bytesOf=string=>Uint8Array.from(string,c=>c.charCodeAt(0));
  function byteString(bytes){
    let raw="";
    for(let n=0;n<bytes.length;n+=8192)raw+=String.fromCharCode(...bytes.subarray(n,n+8192));
    return raw;
  }
  const tick=R.TICK;
  const tickOf=mm=>{
    if(!Number.isFinite(mm)||Math.abs(mm)>5e8)throw Error("Coordinate exceeds the supported schematic range.");
    return Math.round(mm/tick);
  };
  function same(a,b){
    if(a===b)return true;
    if(!a||!b||typeof a!=="object"||typeof b!=="object"||Array.isArray(a)!==Array.isArray(b))return false;
    const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]));
  }
  class Record {
    constructor(bytes,flags){
      this.bytes=bytes;this.flags=flags;this.dirty=false;
      if(flags)return;
      const raw=byteString(bytes),end=raw.search(/\0*$/);
      this.tail=raw.slice(end);this.fields=raw.slice(0,end).split("|");
      this.reindex();
    }
    reindex(){
      this.index=new Map();
      for(let i=0;i<this.fields.length;i++){
        const part=this.fields[i],s=part.indexOf("=");if(s<=0)continue;
        const key=part.slice(0,s).trim().toUpperCase();
        this.index.set(key,this.index.has(key)?-1:i);
      }
    }
    raw(key){
      const i=this.index?.get(key.toUpperCase());if(i==null)return undefined;
      if(i<0)throw Error("Duplicate schematic field "+key+" is ambiguous.");
      const field=this.fields[i];return field.slice(field.indexOf("=")+1);
    }
    text(key){
      const alias=this.raw("%UTF8%"+key);
      return alias===undefined?R.decodeCp1252(bytesOf(this.raw(key)??"")):utf8.decode(bytesOf(alias));
    }
    set(key,value){
      const upper=key.toUpperCase(),old=this.raw(upper);
      if(old===value)return;
      this.dirty=true;
      if(old===undefined){this.index.set(upper,this.fields.length);this.fields.push(key+"="+value);}
      else {const i=this.index.get(upper),prior=this.fields[i];this.fields[i]=prior.slice(0,prior.indexOf("=")+1)+value;}
    }
    setText(key,text){
      if(typeof text!=="string"||!text.trim()||text.startsWith("=")||/[\u0000-\u001f\u007f|]/.test(text)||utf8.decode(encoder.encode(text))!==text)throw Error("Use nonempty literal text without control characters, an initial equals sign or a pipe for this Altium field.");
      if(this.raw(key)===undefined&&this.raw("%UTF8%"+key)===undefined)throw Error("The original schematic has no source text field for this change.");
      const asciiFallback=byteString(R.encodeCp1252(text));
      if(this.raw("%UTF8%"+key)!==undefined || /[^\x20-\x7e]/.test(text)){
        if(this.raw("%UTF8%"+key)===undefined){
          // Altium places the UTF-8 spelling ahead of the legacy spelling,
          // separated by three pipes. Keep this layout when introducing one.
          const i=this.index.get(key.toUpperCase());
          const prev=this.fields[i], prefix=prev.slice(0,prev.indexOf("=")+1);
          this.fields.splice(i,1,"%UTF8%"+prefix+byteString(encoder.encode(text)),"","",prefix+asciiFallback);
          this.reindex();this.dirty=true;return;
        }
        this.set("%UTF8%"+key,byteString(encoder.encode(text)));
      }
      if(this.raw(key)!==undefined)this.set(key,asciiFallback);
    }
    integer(key){
      const raw=this.raw(key);if(raw===undefined)return 0;
      if(!/^[+-]?\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw Error("Invalid source coordinate "+key+".");
      return Number(raw);
    }
    ticks(key){return this.integer(key)*100000+this.integer(key+"_Frac");}
    coordinate(key,value){
      if(!Number.isSafeInteger(value)||Math.abs(value)>2147483647*100000)throw Error("Altium coordinate is out of range.");
      const whole=Math.trunc(value/100000),fraction=value-whole*100000;
      if(this.ticks(key)===value)return;
      this.set(key,String(whole));
      if(fraction||this.raw(key+"_Frac")!==undefined)this.set(key+"_Frac",String(fraction));
    }
    resizeWire(count,previous){
      if(previous===count)return;
      for(const key of this.index.keys()){
        const coord=/^[XY](\d+)(?:_FRAC)?$/.exec(key);
        if((coord&&Number(coord[1])>previous)||(!coord&&/\d+(?:_FRAC)?$/.test(key)))throw Error("A wire has extra indexed fields. Its vertex count cannot be changed safely.");
      }
      if(count<previous){
        this.fields=this.fields.filter(field=>{
          const m=/^[XY](\d+)(?:_FRAC)?=/i.exec(field);return !m||Number(m[1])<=count;
        });
        this.reindex();
      }
      this.set("LocationCount",String(count));
    }
    output(){return this.dirty?bytesOf(this.fields.join("|")+this.tail):this.bytes;}
  }
  function split(bytes){
    const records=[];
    let n=0,header;
    while(n<bytes.length){
      const found=WaffleAltiumRecords.frame(bytes,n,4,["Truncated SchDoc record header.","Truncated SchDoc record."]);
      n=found.end;
      const record=new Record(found.payload,found.flag);
      if(!records.length && record.raw("HEADER")){
        if(header)throw Error("Multiple schematic record headers cannot be mapped unambiguously.");
        header=record;
      }else records.push(record);
    }
    if(!header)throw Error("A binary Altium schematic FileHeader is required.");
    return {header,records};
  }
  function join(records,parts){
    const out=new Uint8Array(parts.reduce((size,p)=>size+4+p.length,0)),view=new DataView(out.buffer);
    let offset=0;
    for(let i=0;i<parts.length;i++){
      const p=parts[i];if(p.length>0xffffff)throw Error("Altium schematic record is too large.");
      view.setUint32(offset,records[i].flags*0x1000000+p.length,true);out.set(p,offset+4);offset+=4+p.length;
    }
    return out;
  }
  function setWirePoints(record,points){
    const count=record.integer("LocationCount");
    if(!Array.isArray(points)||points.length<2||points.length>100000)throw Error("Invalid SchDoc wire vertex count.");
    record.resizeWire(points.length,count);
    for(let k=0;k<points.length;k++){
      const p=points[k];if(!Array.isArray(p)||p.length!==2)throw Error("Invalid SchDoc wire coordinate.");
      if(k>=count){record.set("X"+(k+1),"0");record.set("Y"+(k+1),"0");}
      record.coordinate("X"+(k+1),tickOf(p[0]));record.coordinate("Y"+(k+1),tickOf(-p[1]));
    }
  }
  // A wire of more than 50 points: its record, with the points past the fiftieth in EX# and EY#, and the
  // record after it, which repeats those from the fiftieth on (sch-import.js vertices). Null for another wire.
  function longWire(records,index){
    const first=records[index].raw("IgnoreOnLoad")==="T"&&index?index-1:index,[wire,rest]=records.slice(first,first+2);
    if(wire.flags||wire.raw("RECORD")!=="27"||!wire.integer("ExtraLocationCount"))return null;
    const count=wire.integer("LocationCount"),extra=wire.integer("ExtraLocationCount");
    if(count<1||extra<1||count+extra>wire.index.size)throw Error("The number of points of a long wire is damaged. Edit this wire in Altium.");
    if(!rest||rest.flags||rest.raw("IgnoreOnLoad")!=="T"||rest.raw("UniqueID")!==wire.raw("UniqueID"))throw Error("The second record of a long wire is missing. Edit this wire in Altium.");
    return {wire,rest,whole:index===first};
  }
  function setLongWire({wire,rest,whole},before,points){
    const count=wire.integer("LocationCount");
    // Earlier imports read the two records as two wires.
    if(!whole||before.length===count)return setWirePoints(whole?wire:rest,points);
    if(points.length<before.length)throw Error("Points cannot be taken out of a wire that has more than "+count+". Edit this wire in Altium.");
    for(let k=0;k<count;k++){wire.coordinate("X"+(k+1),tickOf(points[k][0]));wire.coordinate("Y"+(k+1),tickOf(-points[k][1]));}
    setWirePoints(rest,points.slice(count-1));
    wire.set("ExtraLocationCount",String(points.length-count));
  }
  function settleLongWire({wire,rest}){
    const count=wire.integer("LocationCount"),extra=wire.integer("ExtraLocationCount");
    if(rest.integer("LocationCount")!==extra+1||["X","Y"].some(a=>wire.ticks(a+count)!==rest.ticks(a+1)))
      throw Error("A wire with more points than "+count+" is in two parts here. Move both parts together, and keep their number of points.");
    for(let k=1;k<=extra;k++)for(const a of ["X","Y"])wire.coordinate("E"+a+(count+k),rest.ticks(a+(k+1)));
  }
  const isAdditionalOwner=r=>/^(?:t|true|1)$/i.test(String(r.raw("OWNERINDEXADDITIONALLIST")||"").trim());
  function additionalFileHeaderOwner(r){
    if(r.flags||isAdditionalOwner(r))return -1;
    const raw=r.raw("OWNERINDEX");
    if(raw===undefined)return -1;
    if(!/^-?\d+$/.test(raw))throw Error("Invalid schematic owner index in Additional stream.");
    return Number(raw);
  }
  function appendWiring(streams,header,records,context,changes,appended,oldToNew=null,addRecords=[]){
    const additions=(context.additions||[]).filter(i=>i.kind!=="part");
    if(!additions.length)return;
    if(header.raw("HEADER")!=="Protel for Windows - Schematic Capture Binary File Version 5.0" ||
        header.raw("Weight")===undefined || header.integer("Weight")!==records.length || records[0]?.raw("RECORD")!=="31" ||
        records.some(r=>r.flags) || [...streams.keys()].some(path=>!["fileheader","storage","additional"].includes(path)))
      throw Error("This sheet layout cannot append new or unlinked wires or junctions. Use a Waffle or KiCad export.");
    const styleByRecord=new Map();
    for(const i of context.beforeDoc.items){
      if(!i.schSource)continue;
      const mapped=oldToNew?oldToNew.get(i.schSource.record):i.schSource.record;
      if(mapped!==undefined)styleByRecord.set(mapped,i.schPaint);
    }
    const templates={wire:[],junction:[]},uids=new Set();
    if(header.raw("UniqueID"))uids.add(header.raw("UniqueID").toUpperCase());
    let highestIndex=-1;
    for(const r of addRecords){
      if(r.flags)continue;
      const uid=r.raw("UniqueID");
      if(uid)uids.add(uid.toUpperCase());
      if((r.raw("OwnerIndex")===undefined||r.raw("OwnerIndex")==="-1")&&r.raw("IndexInSheet")!==undefined)
        highestIndex=Math.max(highestIndex,r.integer("IndexInSheet"));
    }
    for(let n=0;n<records.length;n++){
      const r=records[n],uid=r.raw("UniqueID");
      if(uid)uids.add(uid.toUpperCase());
      if(r.raw("OwnerIndex")!==undefined && r.raw("OwnerIndex")!=="-1")continue;
      if(r.raw("IndexInSheet")!==undefined)highestIndex=Math.max(highestIndex,r.integer("IndexInSheet"));
      const t=r.raw("RECORD"),kind=t==="27"?"wire":t==="29"?"junction":null;
      if(!kind || r.raw("OwnerPartId")!=="-1" || r.raw("IndexInSheet")===undefined)continue;
      // Do not inherit locks, harness associations, record extensions or other
      // unmodelled attributes by copying a random wire from a sheet.
      const allowed=kind==="wire"?/^(RECORD|INDEXINSHEET|OWNERINDEX|OWNERPARTID|UNIQUEID|LINEWIDTH|COLOR|AREACOLOR|LOCATIONCOUNT|[XY]\d+(_FRAC)?)$/:
        /^(RECORD|INDEXINSHEET|OWNERINDEX|OWNERPARTID|UNIQUEID|COLOR|LOCATION\.[XY](_FRAC)?)$/;
      if([...r.index.keys()].some(key=>!allowed.test(key)) || uid && !/^[A-Z]{8}$/.test(uid))continue;
      if(kind==="wire" && r.integer("IndexInSheet")<0 || kind==="junction" && r.integer("IndexInSheet")!==-1)continue;
      templates[kind].push({r,paint:styleByRecord.get(n)});
    }
    function uniqueID(id){
      for(let n=0;;n++){
        const digest=WaffleSourceFile.sha256(encoder.encode("Waffle/SchDoc/"+id+"/"+n));
        let text="";for(let i=0;i<16;i+=2)text+=String.fromCharCode(65+parseInt(digest.slice(i,i+2),16)%26);
        if(!uids.has(text)){uids.add(text);return text;}
      }
    }
    for(const item of additions){
      // A junction's auto mark (true) has no Altium field: the dot is written as an ordinary Altium Junction record.
      const w=item.kind==="wire",allowed=w?["id","kind","points","schPaint"]:["id","kind","x","y","schPaint","auto"];
      if(!templates[item.kind] || Object.keys(item).some(k=>!allowed.includes(k)) || "auto" in item && item.auto!==true)throw Error("New "+item.kind+" has a field that cannot be written to this Altium sheet.");
      const template=templates[item.kind].find(t=>(!item.schPaint || same(t.paint,item.schPaint)) && t.r.raw("UniqueID")!==undefined)
        || templates[item.kind].find(t=>!item.schPaint || same(t.paint,item.schPaint));
      if(!template)throw Error("No compatible native "+item.kind+" template exists on this sheet.");
      const r=new Record(template.r.bytes,0);
      if(r.raw("UniqueID")!==undefined)r.set("UniqueID",uniqueID(item.id));
      if(w){
        if(highestIndex>=2147483646)throw Error("The sheet object index exceeds its native range.");
        r.set("IndexInSheet",String(++highestIndex));setWirePoints(r,item.points);
        for(let i=1;i<item.points.length;i++)if(tickOf(item.points[i][0])===tickOf(item.points[i-1][0]) && tickOf(item.points[i][1])===tickOf(item.points[i-1][1]))
          throw Error("A new wire has a zero-length native segment.");
      }else{
        r.coordinate("Location.X",tickOf(item.x));r.coordinate("Location.Y",tickOf(-item.y));
      }
      if(appended.has(item.id))throw Error("Two new schematic objects share an identity.");
      const record=records.length;appended.set(item.id,{record,role:item.kind});records.push(r);
      const label=globalThis.WafflePCBPatch?.describeItem?.(item)||item.kind;
      changes.push({record,object:label,field:"Added "+item.kind,before:"—",after:w?item.points:[item.x,item.y]});
    }
    header.set("Weight",String(records.length));
  }
  function deleteParts(streams,header,records,children,context,changes,addRecords=[]){
    const removedParts=(context.removals||[]).filter(i=>i.kind==="part");
    const renamed=new Map();
    if(!removedParts.length)return {records,renamed,oldToNew:null,removedCount:0};
    if(records.some(r=>r.flags)||addRecords.some(r=>r.flags))throw Error("Deleting a component requires all records to use the supported text layout.");
    const deleted=new Set();
    for(const item of removedParts){
      const src=item?.schSource;
      if(!src||src.role!=="part"||!Number.isInteger(src.record)||records[src.record]?.raw("RECORD")!=="1")
        throw Error("A removed schematic component has no matching source RECORD=1.");
      const pending=[src.record],visited=new Set();
      for(let c=0;c<pending.length;c++){
        const n=pending[c];
        if(visited.has(n))throw Error("Cyclic component ownership in source schematic.");
        visited.add(n);deleted.add(n);
        for(const child of children.get(n)||[])pending.push(child);
      }
      const label=globalThis.WafflePCBPatch?.describeItem?.(item)||item.ref||"Component";
      changes.push({record:src.record,object:label,field:"Removed part",before:item.ref||item.id,after:"—"});
    }
    const oldToNew=new Map(),kept=[];
    for(let i=0;i<records.length;i++){
      if(deleted.has(i))continue;
      oldToNew.set(i,kept.length);
      kept.push(records[i]);
    }
    for(const r of kept){
      const rawOwner=r.raw("OWNERINDEX");
      if(rawOwner===undefined)continue;
      const oldOwner=Number(rawOwner);
      if(oldOwner<0)continue;
      const newOwner=oldToNew.get(oldOwner);
      if(newOwner===undefined)throw Error("A surviving schematic record references a deleted owner.");
      if(newOwner!==oldOwner)r.set("OwnerIndex",String(newOwner));
    }
    for(const r of addRecords){
      const oldOwner=additionalFileHeaderOwner(r);
      if(oldOwner<0)continue;
      if(deleted.has(oldOwner))throw Error("An additional schematic record belongs to the deleted component.");
      const newOwner=oldToNew.get(oldOwner);
      if(newOwner===undefined)throw Error("A surviving additional schematic record references a deleted owner.");
      if(newOwner!==oldOwner)r.set("OwnerIndex",String(newOwner));
    }
    for(const item of context.beforeDoc?.items||[]){
      const src=item?.schSource;
      if(!src||!Number.isInteger(src.record)||src.record>=records.length||deleted.has(src.record))continue;
      const ni=oldToNew.get(src.record);
      if(ni!==undefined&&ni!==src.record)renamed.set(JSON.stringify([src.record,src.role]),JSON.stringify([ni,src.role]));
    }
    if(header.raw("Weight")!==undefined)header.set("Weight",String(kept.length));
    return {records:kept,renamed,oldToNew,removedCount:deleted.size};
  }
  function appendParts(streams,header,records,context,changes,appended,addRecords=[]){
    const addedParts=(context.additions||[]).filter(i=>i.kind==="part");
    if(!addedParts.length)return;
    if(header.raw("HEADER")!=="Protel for Windows - Schematic Capture Binary File Version 5.0" ||
        records[0]?.raw("RECORD")!=="31" || records.some(r=>r.flags))
      throw Error("This sheet layout cannot append new schematic components. Use a Waffle or KiCad export.");
    if(header.raw("Weight")!==undefined && header.integer("Weight")!==records.length)
      throw Error("Schematic FileHeader Weight does not match its record count.");
    const uids=new Set(),usedRefs=new Set();
    if(header.raw("UniqueID"))uids.add(header.raw("UniqueID").toUpperCase());
    let highestIndex=-1;
    for(const r of addRecords){
      if(r.flags)continue;
      const uid=r.raw("UniqueID");if(uid)uids.add(uid.toUpperCase());
      if((r.raw("OwnerIndex")===undefined||r.raw("OwnerIndex")==="-1")&&r.raw("IndexInSheet")!==undefined)
        highestIndex=Math.max(highestIndex,r.integer("IndexInSheet"));
    }
    for(const r of records){
      const uid=r.raw("UniqueID");if(uid)uids.add(uid.toUpperCase());
      if((r.raw("OwnerIndex")===undefined||r.raw("OwnerIndex")==="-1")&&r.raw("IndexInSheet")!==undefined)
        highestIndex=Math.max(highestIndex,r.integer("IndexInSheet"));
      if(r.raw("RECORD")==="34"){
        const ref=r.text("Text").trim().toUpperCase();
        if(ref&&!ref.endsWith("?"))usedRefs.add(ref);
      }
    }
    function uniqueID(seed){
      for(let n=0;;n++){
        let text;
        if(globalThis.WaffleSourceFile?.sha256){
          const digest=WaffleSourceFile.sha256(encoder.encode("Waffle/SchDoc/Part/"+seed+"/"+n));
          text="";for(let i=0;i<16;i+=2)text+=String.fromCharCode(65+parseInt(digest.slice(i,i+2),16)%26);
        }else{
          text=R.uniqueId("Waffle/SchDoc/Part/"+seed+"/"+n);
        }
        if(!uids.has(text)){uids.add(text);return text;}
      }
    }
    const pushRec=fields=>{
      const block=R.textBlock(R.record(fields));
      const idx=records.length;
      records.push(new Record(block.subarray(4),0));
      return idx;
    };
    const at=(stem,p)=>[...R.dxp(stem+".X",p[0]),...R.dxp(stem+".Y",-p[1])];
    const pts=list=>[["LocationCount",list.length],...list.flatMap((p,i)=>[...R.dxp("X"+(i+1),p[0]),...R.dxp("Y"+(i+1),-p[1])])];
    const deg=v=>Math.round(R.mod(v,360)*1000)/1000;
    const linkName=k=>String(k).replace(/^componentlink(\d+)(url|description)$/i,(_,n,f)=>"ComponentLink"+n+(f.length===3?"URL":"Description")).replace(/^helpurl$/i,"HelpURL");
    const sheetFonts=context.afterDoc?.schDrawing?.font||context.beforeDoc?.schDrawing?.font||[];
    const fontIdFor=paint=>{
      if(!paint?.family&&!paint?.size)return 1;
      const idx=sheetFonts.findIndex(f=>f&&f.family===paint.family&&Math.abs((f.size||0)-(paint.size||0))<1e-3&&!!f.bold===!!paint.bold&&!!f.italic===!!paint.italic&&!!f.underline===!!paint.underline);
      return idx>=0?idx+1:1;
    };
    const {justCode,textOrient,lineWidthCode}=R;

    for(const item of addedParts){
      const label=globalThis.WafflePCBPatch?.describeItem?.(item)||item.ref||"Component";
      const def=context.afterDefs?.get(item.def),sym=def?.symbol;
      if(!sym)throw Error(label+" has no schematic symbol geometry.");
      const angle=R.mod(item.angle||0,360),q=Math.round(angle/90)%4;
      if(Math.abs(angle-q*90)>1e-6)throw Error(label+" · non-cardinal rotation ("+angle+"°) cannot be written to Altium SchDoc.");
      const refUpper=String(item.ref||"").trim().toUpperCase();
      if(refUpper&&!refUpper.endsWith("?")&&usedRefs.has(refUpper))throw Error("The added schematic designator already exists: "+refUpper);
      if(refUpper&&!refUpper.endsWith("?"))usedRefs.add(refUpper);
      const mirror=!!item.mirror;
      const placed={...item,angle:q*90,mirror},world=p=>Waffle.world(p,placed);
      const {part:gate,partCount}=R.placedPart(sym.parts,item);
      const modes=Waffle.displayModesOf?Waffle.displayModesOf(sym):(sym.alternate?["Normal","De Morgan"]:["Normal"]);
      const activeMode=Waffle.partDisplayMode?Waffle.partDisplayMode(item):(Number.isInteger(item.displayMode)&&item.displayMode>=0?item.displayMode:(item.alt?1:0));
      const modeCount=Math.max(modes.length,activeMode+1,1);
      const hasAlt=modeCount>1,allModes=Array.from({length:modeCount},(_,m)=>m);
      const modeOf=x=>Waffle.itemDisplayMode?Waffle.itemDisplayMode(x):(Number.isInteger(x?.displayMode)&&x.displayMode>=0?x.displayMode:(x?.alt===true?1:x?.alt===false?0:null));
      const kindCode=R.COMPONENT_KIND_TO_CODE[def.componentKind]||(sym.netTie?3:0);
      const orient=mirror?q:(4-q)%4;
      const ownerIdx=pushRec([
        ["RECORD",1],["LibReference",def.name||"Symbol"],
        ...(def.description?[["ComponentDescription",def.description]]:[]),
        ["PartCount",partCount],["DisplayModeCount",modeCount],
        ...(activeMode>0?[["DisplayMode",activeMode]]:[]),
        ["IndexInSheet",++highestIndex],["OwnerPartId",-1],
        ...at("Location",[item.x,item.y]),["CurrentPartId",gate],["Orientation",orient],
        ...(mirror?[["IsMirrored","T"]]:[]),
        ...(kindCode?[["ComponentKind",kindCode]]:[]),
        ["LibraryPath","*"],["SourceLibraryName","*"],["SheetPartFileName","*"],["TargetFileName","*"],
        ["UniqueID",uniqueID(item.id+"/comp")],["AreaColor",11599871],["Color",128],["PartIDLocked","F"],
        ["DesignItemId",def.name||"Symbol"]
      ]);
      const owned=(owner,part,mode,fields)=>pushRec([...fields.slice(0,1),["OwnerIndex",owner],["IsNotAccesible","T"],["OwnerPartId",part],...(mode?[["OwnerPartDisplayMode",mode]]:[]),...fields.slice(1)]);

      // Detect 2-point pin leads and emit RECORD=2 pins across display modes for the active gate
      const inGate=x=>!(sym.parts>1)||!(x.part>0)||x.part===gate;
      const gatePins=(sym.pins||[]).filter(inGate),pinText=Waffle.pinTextShown(def,gatePins);
      const shapes=(sym.shapes||[]).filter(inGate),used=new Set();
      const leadsAt=R.pinLeads(shapes);
      let pinSeq=0;
      for(const pin of gatePins){
        const hot=[pin.x,pin.y];
        const pMode=modeOf(pin);
        const pinModes=hasAlt&&pMode==null?allModes:[hasAlt&&pMode!=null?pMode:0];
        const swap=pin.swapGroup??pin.pinGroup,swapId=swap==null?"":String(swap).trim();
        const swapPart=R.formatSwapIdPart?R.formatSwapIdPart(pin.partSwapGroup,pin.partSwapSeq):"";
        for(const pinMode of pinModes){
          const cands=leadsAt(hot).filter(k=>{
            if(used.has(pinMode+":"+k))return false;
            const shMode=modeOf(shapes[k]);
            return !hasAlt||shMode==null||shMode===pinMode;
          });
          let body=hot,len=0;
          if(!pin.hidden&&cands.length>=1){
            const best=cands.find(k=>{
              const o=Waffle.same(shapes[k].points[0],hot)?shapes[k].points[1]:shapes[k].points[0];
              return Math.abs(o[0]-hot[0])<1e-6||Math.abs(o[1]-hot[1])<1e-6;
            });
            if(best!==undefined){
              const s=shapes[best],o=Waffle.same(s.points[0],hot)?s.points[1]:s.points[0];
              used.add(pinMode+":"+best);body=o;len=Math.hypot(hot[0]-o[0],hot[1]-o[1]);
            }
          }
          const wb=world(body),wh=world(hot),d=[wh[0]-wb[0],wh[1]-wb[1]];
          const rot=len?(Math.abs(d[0])>=Math.abs(d[1])?(d[0]>0?0:2):(d[1]<0?1:3)):0;
          const flags=rot|(pin.hidden?4:0)|(pinText.get(pin).name?8:0)|(pinText.get(pin).number?16:0);
          pushRec([
            ["RECORD",2],["OwnerIndex",ownerIdx],["OwnerPartId",gate],["OwnerPartDisplayMode",pinMode],
            ["FormalType",1],["Electrical",R.pinElectricalCode(pin.electrical)],["PinConglomerate",flags],
            ...R.dxp("PinLength",len),...at("Location",wb),
            ["Name",pin.name||""],["Designator",pin.number||""],
            ...(swapId&&swapId!=="0"?[["SwapIdPin",swapId]]:[]),
            ...(swapPart?[["SwapIdPart",swapPart]]:[]),
            ["UniqueID",uniqueID(item.id+"/pin/"+(pinSeq++))]
          ]);
        }
      }

      // Emit owned symbol graphics
      let shSeq=0;
      const emitShape=(s,mode)=>{
        const ink=R.colorRef(s.schPaint?.ink,128),fillCol=R.colorRef(s.schPaint?.fill,11599871),lw=lineWidthCode(s.schPaint?.width);
        const uid=["UniqueID",uniqueID(item.id+"/sh/"+(shSeq++))];
        if(s.kind==="path"){
          const C=globalThis.WaffleSchCurves,arc=Waffle.pathArc(s),bezier=!arc&&C?.bezier?.(s);
          if(bezier){owned(ownerIdx,gate,mode,[["RECORD",5],["LineWidth",lw],["Color",ink],...pts(bezier.map(world)),uid]);return;}
          const symArc=!arc&&C?.arc?.(s),el=!arc&&!symArc&&C?.ellipse?.(s);
          if(arc||symArc||el){
            let c,a,b,sweep;
            if(arc){const t=Waffle.rad(arc.start);c=arc.c;a=[arc.r*Math.cos(t),-arc.r*Math.sin(t)];b=[-arc.r*Math.sin(t),-arc.r*Math.cos(t)];sweep=Waffle.arcSweep(arc);}
            else if(symArc){const t=Waffle.rad(symArc.start);c=[symArc.x,symArc.y];a=[symArc.r*Math.cos(t),symArc.r*Math.sin(t)];b=[-symArc.r*Math.sin(t),symArc.r*Math.cos(t)];sweep=symArc.end-symArc.start;}
            else({c,a,b,sweep}=el);
            const vec=(c0,d0)=>{const p=world([c0[0]+d0[0],c0[1]+d0[1]]),q=world(c0);return [p[0]-q[0],p[1]-q[1]];};
            [a,b]=[vec(c,a),vec(c,b)];c=world(c);
            const scale=Math.max(Math.hypot(...a),Math.hypot(...b));
            if(scale>0&&Math.abs(a[0]*a[1]+b[0]*b[1])<=scale*(scale*1e-5+4e-6)){
              const rx=Math.hypot(a[0],b[0]),ry=Math.hypot(a[1],b[1]);
              const ang=t=>{const r=Waffle.rad(t),x=a[0]*Math.cos(r)+b[0]*Math.sin(r),y=a[1]*Math.cos(r)+b[1]*Math.sin(r);return Math.atan2(-y/ry,x/rx)*180/Math.PI;};
              const ccw=(a[0]*b[1]-a[1]*b[0])*sweep<0,full=Math.abs(sweep)>=360-1e-9;
              const [from,to]=full?[0,360]:ccw?[deg(ang(0)),deg(ang(sweep))]:[deg(ang(sweep)),deg(ang(0))];
              const round=Math.abs(rx-ry)<=1e-6*scale+2e-6;
              if(full&&(s.closed||s.fill)){
                owned(ownerIdx,gate,mode,[["RECORD",8],...at("Location",c),...R.dxp("Radius",rx),...R.dxp("SecondaryRadius",ry),["LineWidth",lw],["Color",ink],["AreaColor",fillCol],["IsSolid",R.T(!!s.fill)],uid]);
              }else{
                owned(ownerIdx,gate,mode,[["RECORD",round?12:11],...at("Location",c),...R.dxp("Radius",rx),...(round?[]:R.dxp("SecondaryRadius",ry)),["LineWidth",lw],["StartAngle",from],["EndAngle",to],["Color",ink],uid]);
              }
              return;
            }
          }
          if(s.points?.length>=2){
            let ps=s.points.map(world);
            if((s.closed||s.fill)&&ps.length>=3){
              if(Waffle.same(ps[0],ps.at(-1)))ps=ps.slice(0,-1);
              owned(ownerIdx,gate,mode,[["RECORD",7],["LineWidth",lw],["Color",ink],["AreaColor",fillCol],["IsSolid",R.T(!!s.fill)],...pts(ps),uid]);
            }else if(ps.length===2){
              owned(ownerIdx,gate,mode,[["RECORD",13],["LineWidth",lw],["Color",ink],...at("Location",ps[0]),...at("Corner",ps[1]),uid]);
            }else{
              owned(ownerIdx,gate,mode,[["RECORD",6],["LineWidth",lw],["Color",ink],...pts(ps),uid]);
            }
          }
        }else if(s.kind==="circle"){
          owned(ownerIdx,gate,mode,[["RECORD",8],...at("Location",world([s.x,s.y])),...R.dxp("Radius",s.r),...R.dxp("SecondaryRadius",s.r),["LineWidth",lw],["Color",ink],["AreaColor",fillCol],["IsSolid",R.T(!!s.fill)],uid]);
        }else if(s.kind==="text"&&s.text&&!Waffle.isPinText(s)){
          const tp=s.schPaint;
          const j=justCode(tp,mirror),o=textOrient(tp,q*90);
          owned(ownerIdx,gate,mode,[["RECORD",4],...at("Location",world([s.x,s.y])),["Color",R.colorRef(tp?.ink,8388608)],["FontID",fontIdFor(tp)],...(j?[["Justification",j]]:[]),...(o?[["Orientation",o]]:[]),["Text",s.text],uid]);
        }
      };
      shapes.forEach((s,k)=>{
        const shMode=modeOf(s);
        const shModes=hasAlt&&shMode==null?allModes:[hasAlt&&shMode!=null?shMode:0];
        for(const m of shModes)if(!used.has(m+":"+k))emitShape(s,m);
      });

      // Emit RECORD=34 Designator, RECORD=41 Comment & Parameters
      const refPos=item.refAt?world(item.refAt):[item.x,item.y-5];
      const refPaint=item.schPaint?.ref;
      const refJ=justCode(refPaint),refO=textOrient(refPaint,q*90);
      pushRec([
        ["RECORD",34],["OwnerIndex",ownerIdx],["IndexInSheet",-1],["OwnerPartId",-1],
        ...at("Location",refPos),["Color",R.colorRef(refPaint?.ink,8388608)],["FontID",fontIdFor(refPaint)],
        ...(refJ?[["Justification",refJ]]:[]),...(refO?[["Orientation",refO]]:[]),
        ["Text",item.ref||""],["Name","Designator"],["ReadOnlyState",1],
        ...(item.showRef===false?[["IsHidden","T"]]:[]),
        ["UniqueID",uniqueID(item.id+"/desig")]
      ]);
      // RECORD=41: the field that shows the value (at valueAt), then the other parameters.
      let paramSeq=0;
      for(const f of R.componentParameters(def,item,item.value??"")){
        const pPaint=f.shown?item.schPaint?.value:item.schPaint?.parameters?.[f.name];
        const pAt=f.shown?(item.valueAt?world(item.valueAt):[item.x,item.y+5]):pPaint?.at?world(pPaint.at):[item.x,item.y];
        const pJ=justCode(pPaint),pO=textOrient(pPaint,q*90),hidden=f.shown?item.showValue===false:!item.paramShow?.[f.name];
        pushRec([
          ["RECORD",41],["OwnerIndex",ownerIdx],["IndexInSheet",-1],["OwnerPartId",-1],
          ...at("Location",pAt),["Color",R.colorRef(pPaint?.ink,8388608)],["FontID",fontIdFor(pPaint)],
          ...(pJ?[["Justification",pJ]]:[]),...(pO?[["Orientation",pO]]:[]),
          ...(hidden?[["IsHidden","T"]]:[]),...(!f.shown&&pPaint?.caption?[["ShowName","T"]]:[]),
          ["Text",f.text],["Name",linkName(f.name)],["UniqueID",uniqueID(item.id+(f.shown?"/comment":"/param/"+(paramSeq++)))]
        ]);
      }

      // The implementation list: the placed footprint first, then the definition's other models.
      const wantFp=String(item.footprintName||"").trim();
      const resolvedFp=Waffle.resolveFootprint?Waffle.resolveFootprint(def,item):def.footprint;
      const matchedFp=wantFp&&resolvedFp&&String(resolvedFp.name||"").trim().toLowerCase()===wantFp.toLowerCase()?resolvedFp:null;
      const activeFpName=wantFp?(matchedFp?.name?.trim()||wantFp):String(def.footprintName||resolvedFp?.name||"").trim();
      const activeModel=(def.footprintModels||[]).find(fm=>String(fm?.name||"").trim().toLowerCase()===activeFpName.toLowerCase());
      const activePinMap=(matchedFp?.pinMap)||(resolvedFp&&String(resolvedFp.name||"").trim().toLowerCase()===activeFpName.toLowerCase()?resolvedFp.pinMap:null)||activeModel?.pinMap||def.pinMap||null;
      R.modelRecords((owner,fields)=>pushRec([fields[0],["OWNERINDEX",owner],["OWNERPARTID",-1],...fields.slice(1)]),ownerIdx,def,[{name:activeFpName,pinMap:activePinMap},
        {name:def.footprint?.name,pinMap:def.footprint?.pinMap||def.pinMap},{name:def.footprintName,pinMap:def.pinMap},...(def.footprints||[]),...(def.footprintModels||[])]);

      if(appended.has(item.id))throw Error("Two new schematic objects share an identity.");
      appended.set(item.id,{record:ownerIdx,role:"part"});
      changes.push({record:ownerIdx,object:label,field:"Added part",before:"—",after:[item.x,item.y]});
    }
    if(header.raw("Weight")!==undefined)header.set("Weight",String(records.length));
  }
  const ignored=new Set(["id","def","link","schSource"]);
  function plan(streams,edits,context={}){
    const source=streams.get("fileheader");if(!source)throw Error("Missing SchDoc FileHeader stream.");
    const {header,records:initialRecords}=split(source),children=new Map(),changes=[],renamedDesig=new Map(),longWires=[];
    const initialLen=initialRecords.length;
    const additionalBytes=streams.get("additional");
    const additionalData=additionalBytes?.length?split(additionalBytes):null;
    const addRecords=additionalData?.records||[];
    let records=initialRecords;
    for(let i=0;i<records.length;i++){
      const owner=records[i].raw("OWNERINDEX");
      if(owner===undefined)continue;
      if(!/^-?\d+$/.test(owner))throw Error("Invalid schematic owner index.");
      const index=Number(owner);if(index<0)continue;
      if(!children.has(index))children.set(index,[]);children.get(index).push(i);
    }
    function childText(index,type,allow){
      const found=(children.get(index)||[]).filter(i=>records[i].raw("RECORD")===type&&allow(records[i].text("Name").toUpperCase()));
      if(found.length>1)throw Error("Multiple source parameter records match this component. Edit them in Altium.");
      return found[0];
    }
    function transformOwned(index,before,after){
      if(records.some(r=>r.flags))throw Error("Component transformation requires all pin and child records to use the supported text layout.");
      const a0=R.mod(before.angle||0,360),a1=R.mod(after.angle||0,360);
      const qAfter=Math.round(a1/90)%4;
      if(Math.abs(a1-qAfter*90)>1e-6)throw Error((before.ref||"Component")+" · non-cardinal rotation ("+a1+"°) cannot be written to Altium SchDoc.");
      const m0=!!before.mirror,m1=!!after.mirror,flip=m0!==m1;
      const waffleTurn=flip?(a1+a0):(a1-a0);
      const qCCW=((-Math.round(waffleTurn/90))%4+4)%4;
      const deltaOrient=Math.round((a1-a0)/90);
      const afterOrient=m1?qAfter:(4-qAfter)%4;
      const ox=tickOf(before.x),oy=tickOf(-before.y),nx=tickOf(after.x),ny=tickOf(-after.y);
      const dx=nx-ox,dy=ny-oy;
      const pt=(x,y)=>{
        if(!qCCW&&!flip)return [x+dx,y+dy];
        let u=x-ox,v=y-oy;
        if(flip)u=-u;
        for(let k=0;k<qCCW;k++)[u,v]=[-v,u];
        return [nx+u,ny+v];
      };
      const pending=[index],visited=new Set();
      for(let cursor=0;cursor<pending.length;cursor++){
        const n=pending[cursor],r=records[n],type=Number(r.raw("RECORD"));
        if(visited.has(n))throw Error("Cyclic component ownership in source schematic.");visited.add(n);
        for(const child of children.get(n)||[])pending.push(child);
        // Implementation model parameters (RECORD=41 owned by RECORD=48) and coordinate-less
        // pin/implementation parameters (e.g. HiddenNetName owned by RECORD=2) carry no coordinates.
        const rawOwner=r.raw("OWNERINDEX");
        const ownerType=rawOwner!==undefined&&Number(rawOwner)>=0?records[Number(rawOwner)]?.raw("RECORD"):undefined;
        const hasLoc=r.raw("Location.X")!==undefined||r.raw("Location.Y")!==undefined||r.raw("Location.X_Frac")!==undefined||r.raw("Location.Y_Frac")!==undefined;
        if(type===41&&(ownerType==="48"||!hasLoc&&["2","45","46","47"].includes(ownerType)))continue;
        function movePair(x,y){
          if(r.raw(x)===undefined&&r.raw(y)===undefined&&r.raw(x+"_Frac")===undefined&&r.raw(y+"_Frac")===undefined)throw Error("A component child has no explicit coordinate pair for transformation.");
          const [tx,ty]=pt(r.ticks(x),r.ticks(y));
          r.coordinate(x,tx);r.coordinate(y,ty);
        }
        if(type===1){
          movePair("Location.X","Location.Y");
          if(qCCW||flip||deltaOrient){
            if(afterOrient!==0||r.raw("Orientation")!==undefined)r.set("Orientation",String(afterOrient));
            if(m1)r.set("IsMirrored","T");
            else if(r.raw("IsMirrored")!==undefined)r.set("IsMirrored","F");
          }
        }else if(type===2){
          movePair("Location.X","Location.Y");
          if(qCCW||flip){
            const flags=r.integer("PinConglomerate"),oldRot=flags&3;
            const nextRot=((flip?(oldRot%2===0?(oldRot+2)%4:oldRot):oldRot)+qCCW)%4;
            r.set("PinConglomerate",String((flags&~3)|nextRot));
          }
        }else if([4,17,25,34,41].includes(type)){
          movePair("Location.X","Location.Y");
          if(deltaOrient){
            const oldO=r.integer("Orientation"),newO=((oldO-deltaOrient)%4+4)%4;
            if(newO!==oldO)r.set("Orientation",String(newO));
          }
          if([4,17,25].includes(type)&&flip){
            const oldJ=r.integer("Justification"),row=Math.floor(oldJ/3),col=oldJ%3;
            const newJ=row*3+(2-col);
            if(newJ!==oldJ)r.set("Justification",String(newJ));
          }
        }else if([8,11,12].includes(type)){
          movePair("Location.X","Location.Y");
          if((type===8||type===11)&&(qCCW&1)&&(r.raw("SecondaryRadius")!==undefined||r.raw("SecondaryRadius_Frac")!==undefined)){
            const rx=r.ticks("Radius"),ry=r.ticks("SecondaryRadius");
            r.coordinate("Radius",ry);r.coordinate("SecondaryRadius",rx);
          }
          if((type===11||type===12)&&(qCCW||flip)){
            const start=Number(r.raw("StartAngle")||0),end=Number(r.raw("EndAngle")||360);
            const rawSpan=((end-start)%360+360)%360;
            if(rawSpan>1e-9&&Math.abs(rawSpan-360)>1e-9){
              const norm=a=>{const v=Math.round(((a%360)+360)%360*1e6)/1e6;return v===360?0:v;};
              const ns=flip?norm(180-end+90*qCCW):norm(start+90*qCCW);
              const ne=flip?norm(180-start+90*qCCW):norm(end+90*qCCW);
              r.set("StartAngle",String(ns));r.set("EndAngle",String(ne));
            }
          }
        }else if(type===29){
          movePair("Location.X","Location.Y");
        }else if([10,14,28].includes(type)){
          const [x1,y1]=pt(r.ticks("Location.X"),r.ticks("Location.Y"));
          const [x2,y2]=pt(r.ticks("Corner.X"),r.ticks("Corner.Y"));
          if(qCCW||flip){
            r.coordinate("Location.X",Math.min(x1,x2));r.coordinate("Location.Y",Math.min(y1,y2));
            r.coordinate("Corner.X",Math.max(x1,x2));r.coordinate("Corner.Y",Math.max(y1,y2));
            if(type===28&&flip){
              const align=r.raw("Alignment");
              if(align==="1")r.set("Alignment","2");
              else if(align==="2")r.set("Alignment","1");
            }
          }else{
            r.coordinate("Location.X",x1);r.coordinate("Location.Y",y1);
            r.coordinate("Corner.X",x2);r.coordinate("Corner.Y",y2);
          }
        }else if(type===13){
          movePair("Location.X","Location.Y");movePair("Corner.X","Corner.Y");
        }else if([5,6,7,27].includes(type)){
          const count=r.integer("LocationCount");if(count<1||count>r.fields.length)throw Error("Invalid component primitive vertex count.");
          for(let k=1;k<=count;k++)movePair("X"+k,"Y"+k);
        }else if(![44,45,46,47,48].includes(type))throw Error("Component owns unsupported schematic record "+type+". Its placement cannot be transferred.");
      }
      if(addRecords.some(r=>r.flags||visited.has(additionalFileHeaderOwner(r))))
        throw Error("This component owns additional object records. Move or transform it in Altium.");
    }
    for(const {before,after} of edits){
      const sourceId=before?.schSource;
      if(!before||!after||!sourceId||!Number.isInteger(sourceId.record)||sourceId.record!==after.schSource?.record||sourceId.role!==after.schSource.role)throw Error("A schematic object has no matching original record. New or removed schematic objects cannot be transferred.");
      const index=sourceId.record,record=records[index];
      if(index>=records.length&&streams.has("additional"))throw Error("Signal harnesses and blankets cannot be changed in a copy of the Altium sheet. Undo this change, or export as KiCad / Save as Waffle project.");
      if(!record||record.flags)throw Error("The original schematic record is unavailable.");
      const type=Number(record.raw("RECORD")),kind=before.kind,role=sourceId.role;
      const fields=[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>!ignored.has(k)&&!same(before[k],after[k]));
      const part=kind==="part"&&role==="part"&&type===1, wire=kind==="wire"&&role==="wire"&&type===27;
      const point=(role==="junction"&&type===29) || (role==="label"&&type===4) || (role==="netlabel"&&[17,25].includes(type));
      const port=role==="portLabel"&&type===18;
      const allow=part?["ref","value","x","y","angle","mirror"]:wire?["points"]:point?(kind==="junction"?["x","y"]:["x","y","text"]):port?["text"]:[];
      const bad=fields.find(k=>!allow.includes(k));
      const label=globalThis.WafflePCBPatch?.describeItem?.(before)||(before.ref||kind);
      if(bad)throw Error(label+" · "+bad+" cannot be transferred to this Altium schematic record. Undo this edit, or export as KiCad / Save as Waffle project.");
      if(part&&(fields.includes("x")||fields.includes("y")||fields.includes("angle")||fields.includes("mirror")))transformOwned(index,before,after);
      for(const field of fields){
        let target=index;
        if(field==="ref"||field==="value"){
          if(field==="ref")target=childText(index,"34",()=>true);
          else{
            const direct=childText(index,"41",s=>s==="VALUE");
            target=direct!==undefined&&records[direct].text("Text")?direct:childText(index,"41",s=>s==="COMMENT");
          }
          if(target===undefined)throw Error("No writable source "+field+" record exists for "+before.ref+".");
          const old=records[target].text("Text");
          if(old.startsWith("=")||old!==before[field])throw Error(before.ref+" uses a computed or inherited "+field+". Its source expression must be edited in Altium.");
          if(field==="ref")renamedDesig.set(target,after.ref);
          records[target].setText("Text",after[field]);
        }else if(field==="text")record.setText(port&&record.text("Name").trim()?"Name":"Text",after.text);
        else if(point&&(field==="x"||field==="y")){
          const key=field==="x"?"Location.X":"Location.Y",value=tickOf(field==="x"?after.x:-after.y),delta=value-record.ticks(key);
          // An off-sheet connector's CrossRef parameters have absolute sheet coordinates.
          if(type===17 && delta)for(const n of children.get(index)||[]){
            const child=records[n];
            if(child.raw("RECORD")==="41" && child.text("Name").toUpperCase()==="CROSSREF")child.coordinate(key,child.ticks(key)+delta);
          }
          record.coordinate(key,value);
        }
        else if(wire&&field==="points"){
          const long=longWire(records,index);
          if(long){setLongWire(long,before.points,after.points);longWires.push(long);}
          else setWirePoints(record,after.points);
        }
        changes.push({record:target,object:globalThis.WafflePCBPatch?.describeItem?.(after)||label,field,before:before[field],after:after[field]});
      }
    }
    longWires.forEach(settleLongWire);
    if(renamedDesig.size){
      const used=new Map();
      for(let n=0;n<records.length;n++){
        if(records[n].raw("RECORD")!=="34")continue;
        const name=String(renamedDesig.get(n)??records[n].text("Text")).trim().toUpperCase();
        if(used.has(name)&&(renamedDesig.has(n)||renamedDesig.has(used.get(name))))throw Error("The edited schematic designator already exists: "+name);
        used.set(name,n);
      }
    }
    const del=deleteParts(streams,header,records,children,context,changes,addRecords);
    records=del.records;
    const preAppendLength=records.length,appended=new Map();
    appendWiring(streams,header,records,context,changes,appended,del.oldToNew,addRecords);
    appendParts(streams,header,records,context,changes,appended,addRecords);
    if(records.length!==initialLen){
      for(const item of context.beforeDoc?.items||[]){
        const src=item?.schSource;
        if(src&&Number.isInteger(src.record)&&src.record>=initialLen)
          del.renamed.set(JSON.stringify([src.record,src.role]),JSON.stringify([records.length+(src.record-initialLen),src.role]));
      }
    }
    const frames=[header,...records],parts=frames.map(r=>r.output()),touched=(appended.size||del.removedCount)?["FileHeader header"]:[];
    for(let i=0;i<records.length;i++){
      const record=records[i],bytes=parts[i+1];
      if(i>=preAppendLength||record.dirty&&(bytes.length!==record.bytes.length||bytes.some((value,n)=>value!==record.bytes[n])))touched.push(i);
    }
    const replacements=touched.length?new Map([["fileheader",join(frames,parts)]]):new Map();
    if(additionalData&&addRecords.some(r=>r.dirty)){
      const addFrames=[additionalData.header,...addRecords],addParts=addFrames.map(r=>r.output());
      replacements.set("additional",join(addFrames,addParts));
      touched.push("Additional");
    }
    return {appended,renamed:del.renamed,records:touched,replacements,changes};
  }
  // An item of the source with its net names spelled as the rest of the project spells them (import-link.js joinSpellings).
  function respelled(original,saved) {
    const spelling=saved.schSource.spelling,shown=(name,now)=>name!==now&&Object.hasOwn(spelling,name)?spelling[name]:name;
    return {...original,...(typeof original.text==="string"?{text:shown(original.text,saved.text)}:{}),
      ...(Array.isArray(original.entries)?{entries:original.entries.map((e,n)=>({...e,name:shown(e.name,saved.entries?.[n]?.name)}))}:{})};
  }
  // The sheet with what its records cannot say taken back to what they do say. source: the item as the file has it.
  function asRecorded(doc,source,project,diagnostics) {
    return {...doc,items:doc.items.map(i=>{
      // The import linked each sheet symbol to the sheet that its file name opens; the record has the file name only.
      if(i.kind==="sheetsymbol")return i.sheet && project && WaffleImportLink.opensChild(project,i)?{...i,sheet:""}:i;
      // A direction edit can promote an older painted net label. Project only this
      // field back to its verified source representation; compare all other fields.
      const raw=Waffle.isOffsheet(i) && source(i);
      if(!raw || !Waffle.isOffsheet(raw))return i;
      const {io,...copy}=i;
      if(io!=null && io!=="unspecified")diagnostics.push("Off-sheet connector "+i.text+" ("+i.id+") lost its "+io+" direction in the Altium copy.");
      return {...copy,kind:raw.kind};
    })};
  }
  // The net of a hidden pin in another letter case is the same net in Altium (import-link.js joinSpellings).
  function sourceSymbol(symbol) {
    if(!symbol?.pins?.some(p=>p.connectTo))return symbol;
    return {...symbol,pins:symbol.pins.map(p=>{
      if(!p.connectTo||!p.hidden)return p;
      const {connectTo,...own}=p,net=Waffle.implicitPowerNet(p).toUpperCase();
      return net===Waffle.implicitPowerNet(own).toUpperCase()?own:{...own,connectTo:net};
    })};
  }
  // The reader works some values out of the sheet around an item (sch-import.js): the end at which a port is met,
  // the wire that joins its two ends, and the last bit of a wire to a pin. An edit nearby changes them, so items
  // are compared by what their own record says, and the nets once more when such a value did change.
  const portBridge = i => i.schSource?.role === "portBridge";
  function ownRecord(i) {
    const offset = i.schSource?.role === "portLabel" && i.schPaint?.offset;
    if (offset) return {...i, x: i.x + offset[0], y: i.y + offset[1], schPaint: {...i.schPaint, offset: [0, 0]}};
    if (i.kind !== "wire" || !(i.points?.length > 2)) return i;
    const short = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= WaffleSCH.PIN_REACH + tick;
    let points = i.points;
    if (short(points[0], points[1])) points = points.slice(1);
    if (points.length > 2 && short(points.at(-1), points.at(-2))) points = points.slice(0, -1);
    return points === i.points ? i : {...i, points};
  }
  // What is connected on a sheet, in an order and with keys that do not depend on ids: for each net, bus and signal
  // harness its pins, ports, labels, entries and wires, and every name it has, as another sheet can meet any of them.
  function connections(doc, defs) {
    const SO = globalThis.WaffleSchObjects, SH = globalThis.WaffleSchHarness;
    if (!SH && doc.items.some(i => i.kind === "harnessconnector" || i.kind === "signalharness" || i.harnessType)) throw Error("The signal harness module is not loaded.");
    const nodes = [], keys = new Map(), nets = new Map(), point = p => p.map(tickOf).join(), at = i => point([i.x, i.y]), net = root => nets.get(root) || nets.set(root, []).get(root);
    const tag = i => i.kind + " " + i.text + "@" + at(ownRecord(i)), entry = (i, e) => i.kind + "@" + at(i) + "/" + e.name + "@" + point(SO.entryPoint(i, e));
    const line = i => i.kind + "@" + ownRecord(i).points.map(point).sort()[0];
    const {wireGroup} = Waffle.connectivity(doc, defs, nodes);
    for (const i of doc.items) {
      if (Waffle.isNetTag(i)) keys.set(i.id, tag(i));
      if (i.entries) i.entries.forEach((e, n) => keys.set(i.id + "/" + n, entry(i, e)));
      if (i.kind === "part") for (const p of Waffle.pins(i, defs.get(i.def), "schematic")) keys.set(i.id + "/" + p.number, i.ref + "-" + p.number + "@" + Waffle.pointKey(p.at));
      if (i.kind === "wire" && !portBridge(i) && wireGroup.has(i.id)) net(wireGroup.get(i.id)).push(line(i));
    }
    for (const [k, root] of nodes) net(root).push(keys.get(k) || k);
    const groups = [...nets.values()];
    for (const b of SO?.busNetworks(doc, {includeUnnamed: true}) || [])
      groups.push([...b.names.map(({item, entry: e}) => e ? entry(item, e) : tag(item)), ...b.buses.filter(i => !portBridge(i)).map(line)]);
    for (const h of SH?.harnessNetworks(doc) || []) groups.push([...h.harnesses.filter(i => !portBridge(i)).map(line), ...h.connectors.map(c => "harnessconnector@" + at(c.item)),
      ...h.ports.map(p => tag(p.item)), ...h.sheetEntries.map(s => entry(s.symbol, s.entry)), ...h.nestedSources.map(s => entry(s.connector, s.entry))]);
    return groups.map(g => [...new Set(g)].sort()).filter(g => g.length).map(g => JSON.stringify(g)).sort();
  }
  // reopened: the copy as it reads, with the names as the project spells them.
  function checkNets(doc,defs,reopened,reopenedDefs) {
    if(!same(connections(doc,defs),connections(reopened,reopenedDefs)))
      throw Error("After these edits Altium would connect a port at its other end, or a wire to a pin close to it, and so change the nets. Undo the last move of a wire or part, or export as KiCad / Save as Waffle project.");
  }
  // Refuses a copy in which edits made Altium join two nets by letter case; what the original has so is a note.
  function checkCase(doc,defs,before,project) {
    const library=[...new Map(defs.map(d=>[d.id,d])).values()],joins=WaffleAltiumNetCase.joins(doc,library,project);
    if(!joins.length)return [];
    const known=WaffleAltiumNetCase.joins(before,library,project),list=l=>l.slice(0,10).map(n=>n.join(" and ")).join("; ")+(l.length>10?"; and "+(l.length-10)+" more":"");
    const added=joins.filter(names=>!known.some(k=>names.every(n=>k.includes(n))));
    if(added.length)throw Error("Altium does not tell capital from small letters in net names, so it would join these nets of the copy: "+list(added)+". Rename one of each, or export as KiCad / Save as Waffle project.");
    return ["Altium joins nets whose names differ only in letter case, in the original as in the copy: "+list(joins)+"."];
  }
  return {plan,respelled,asRecorded,sourceSymbol,portBridge,ownRecord,checkNets,checkCase};
})();
