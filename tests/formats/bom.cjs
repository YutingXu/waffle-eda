"use strict";
const assert=require("node:assert/strict");
const {checkThroughput}=require("../analysis/timing-check.js");
require("../../app/kernel/runtime/project-session.js");
require("../../app/kernel/model/model.js");require("../../app/packages/library/parts.js");require("../../app/shared/encoding-crypto/zip.js");require("../../app/packages/bom/bom.js");require("../../app/packages/bom/bom-ui.js");
const A=Waffle,B=WaffleBOM;

// The displayed view must give the same answers before, during and after idle indexing.
{
  const rows = [
    {refs:["R10","R11","R12"], values:{designator:"R10-R12", comment:"10 kΩ", quantity:3, supplier:"Hidden SKU"}, parts:[{docId:"sheet",id:"first"}]},
    {refs:["C2"], values:{designator:"C2", comment:"10 nF", quantity:1, supplier:""}, parts:[{docId:"sheet",id:"second"}]},
    {refs:["R2"], values:{designator:"R2", comment:"10 kΩ", quantity:1, supplier:"Other"}, parts:[{docId:"sheet",id:"third"}]}
  ];
  const keys = ["comment","quantity"], jobs = new Set();
  let reads = 0;
  const comment = rows[0].values.comment;
  Object.defineProperty(rows[0].values, "comment", {get() { reads++; return comment; }});
  const idle = {idle(fn) { jobs.add(fn); return fn; }, cancel(fn) { jobs.delete(fn); }};
  function step(ms) {
    const [job] = jobs; jobs.delete(job); job({timeRemaining:() => ms});
  }
  const cases = [
    [{query:"R11"}, [0]], [{query:"R10-R12"}, []], [{query:"10 KΩ"}, [0,2]], [{query:"Hidden SKU"}, []],
    [{filters:{designator:"R10 R11", comment:"=10 kΩ"}}, [0]], [{filters:{designator:"=R10 R11 R12 R10-R12"}}, [0]],
    [{filters:{comment:"!10 k", supplier:"="}}, [1]], [{filters:{supplier:"!"}}, [0,2]],
    [{query:"1", filters:{quantity:"=1"}}, [1,2]], [{filters:{supplier:"hidden SKU"}}, [0]],
    [{query:"no such trigram"}, []], [{query:"nF C2"}, []]
  ];
  const index = B.prepareSearch(rows, keys, idle);
  const check = () => {
    for (const [settings, ids] of cases) {
      const expected = ids.map(i => rows[i]);
      assert.deepEqual(index.filter(settings), expected);
      assert.deepEqual(B.filterRows(rows, settings, keys), expected);
    }
    const matches = new Set([JSON.stringify(["sheet","","third"])]);
    assert.deepEqual(index.filter({query:"parts where ...", filters:{comment:"10 kΩ"}}, matches), [rows[2]]);
    assert.equal(index.filter({}), rows);
  };
  assert.equal(jobs.size, 1, "opening a view queues its search index");
  check(); step(0); assert.equal(jobs.size, 1, "a short idle deadline yields"); check();
  while (jobs.size) step(10);
  check();
  const warmReads = reads;
  assert.deepEqual(index.filter({filters:{comment:"10 kΩ"}}), [rows[0],rows[2]]);
  assert.equal(reads, warmReads, "a warm column filter uses the prepared values");
  const other = B.prepareSearch(rows.slice().reverse(), ["supplier","designator","comment"], idle);
  while (jobs.size) step(10);
  assert.deepEqual(other.filter({query:"hidden SKU"}), [rows[0]], "a new visible column is searchable");
  assert.deepEqual(other.filter({query:"10 kΩ"}), [rows[2],rows[0]], "posting lists preserve the new view order");
  assert.deepEqual(other.filter({query:"r"}), [rows[2],rows[0]], "short queries preserve view order");
  assert.deepEqual(other.filter({filters:{designator:"R1"}}), [rows[0]]);
  const closed = B.prepareSearch(rows, keys, idle);
  step(0); const [queued] = jobs; closed.cancel(); assert.equal(jobs.size, 0);
  queued({timeRemaining:() => 10}); assert.equal(jobs.size, 0, "a cancelled callback cannot restart indexing");
  const fallback = B.prepareSearch(rows, keys, {...idle, native:false});
  step(0);
  assert.equal(jobs.size, 0, "yield to the next task before rejoining the WebKit idle queue");
  fallback.cancel();
}

// Designator compression and natural order.
assert.equal(B.compress(["C5","C1","C4","C3"]),"C1, C3-C5");
assert.equal(B.compress(["R10","R9","R2","R1"]),"R1, R2, R9, R10");
assert.equal(B.compress(["R1","R2","R3","R3","R10","R11","R12","R13"]),"R1-R3, R10-R13");
assert.equal(B.compress(["U1A","U1B","TP","J?"]),"J?, TP, U1A, U1B");
assert.equal(B.compress(["C1","C2"],2),"C1-C2");
assert.equal(B.compress(["LED1","LED2","LED3","D1"]),"D1, LED1-LED3");
assert.deepEqual(["R10","r2","R1","C100","C20"].sort(B.naturalCompare),["C20","C100","R1","r2","R10"]);

// The sample project lists every component once with matching board parts.
const p=WaffleParts.example(),[sch,brd]=p.documents;
let c=B.collect(p);
assert.equal(c.source,"schematic");assert.equal(c.parts.length,7);assert.equal(c.excluded.length,0);assert.deepEqual(c.mismatches,[]);
let rows=B.build(c);
assert.deepEqual(rows.map(r=>r.values.designator),["C1","C2","J1","J2","R1","R2","U1"]);
assert.deepEqual(rows.map(r=>r.line),[1,2,3,4,5,6,7]);
assert.equal(rows.find(r=>r.values.designator==="R1").values.footprint,"R_0603");

// Grouping by Comment + Footprint.
function addPair(ref,base){
  const s={...A.clone(sch.items.find(i=>i.ref===base)),id:"s-"+ref,ref,link:"link-"+ref};
  const b={...A.clone(brd.items.find(i=>i.ref===base)),id:"b-"+ref,ref,link:"link-"+ref};
  sch.items.push(s);brd.items.push(b);
}
for(const r of ["C3","C4","C5","C7"])addPair(r,"C2");
addPair("R3","R1");
c=B.collect(p);rows=B.build(c);
const caps=rows.find(r=>r.values.comment==="100 nF");
assert.equal(caps.values.designator,"C2-C5, C7");assert.equal(caps.values.quantity,5);
assert.equal(rows.find(r=>r.values.comment==="10 kΩ").values.designator,"R1, R3");
assert.equal(rows.length,7);assert.equal(c.parts.length,12);
rows=B.build(c,{groupBy:["footprint"]});
const c0603=rows.find(r=>r.values.footprint==="C_0603");
assert.equal(c0603.values.designator,"C1-C5, C7");assert.equal(c0603.values.comment,"10 nF, 100 nF");
assert.equal(B.build(c,{groupBy:[]}).length,12);
rows=B.build(c,{sort:{key:"quantity",dir:-1}});
assert.equal(rows[0].values.designator,"C2-C5, C7");assert.equal(rows[0].line,1);
assert.deepEqual(B.build(c,{sort:{key:"comment",dir:1}}).map(r=>r.values.comment),["10 kΩ","10 nF","100 nF","100 Ω","Buffer","Input","Output"]);

// Exclusions: power and graphic symbols, missing footprints and DNP markers.
const resistor=p.library.find(d=>d.id==="std-r");
p.library.push(
  {id:"pwr-gnd",name:"GND",category:"Power",prefix:"#PWR",value:"GND",symbol:{pins:[{number:"1",name:"GND",x:0,y:0,electrical:7}],shapes:[]}},
  {id:"logo",name:"Logo",category:"Graphics",prefix:"LOGO",value:"Logo",symbol:{pins:[],shapes:[]}},
  {id:"nofp",name:"Mystery",category:"Imported symbols",prefix:"U",value:"Mystery",footprintName:"",symbol:{pins:[{number:"1",x:0,y:0},{number:"2",x:1,y:0}],shapes:[]}},
  {...A.clone(resistor),id:"std-r-dnp",parameters:{DNP:"Yes"}},
  {...A.clone(resistor),id:"std-r-mfr",description:"Thick film resistor",parameters:{Manufacturer:"Yageo","Manufacturer Part Number":"RC0603FR-0710KL",Comment:"=Value",Value:"10k"}});
const put=(ref,def,value,extra={})=>sch.items.push({id:"x-"+ref,kind:"part",def,ref,value,x:0,y:0,angle:0,pinNets:{},link:"lx-"+ref,...extra});
put("#PWR01","pwr-gnd","GND");put("PWR2","pwr-gnd","GND");put("LOGO1","logo","Logo");put("U9","nofp","Mystery");
put("R20","std-r-dnp","100 kΩ");put("R21","std-r","DNP");put("R22","std-r","4.7 kΩ",{dnp:true});
put("R23","std-r-mfr","10k");put("R24","std-r-mfr","10k");
c=B.collect(p);
assert.deepEqual(Object.fromEntries(c.excluded.map(x=>[x.ref,x.reason])),{"#PWR01":"Power or virtual symbol",PWR2:"Power or virtual symbol",
  LOGO1:"Power or virtual symbol",U9:"No footprint",R20:"Do not populate",R21:"Do not populate",R22:"Do not populate"});
assert.equal(c.parts.length,14);
assert.ok(c.params.includes("MANUFACTURER PART NUMBER")&&!c.params.includes("COMMENT"));
assert.equal(B.columns(c).find(x=>x.key==="p:MANUFACTURER PART NUMBER").label,"Manufacturer Part Number");
const mfr=B.build(c).find(r=>r.values.comment==="10k");
assert.deepEqual([mfr.values.designator,mfr.values.description,mfr.values["p:MANUFACTURER"],mfr.values.libref],["R23, R24","Thick film resistor","Yageo","Resistor"]);
assert.ok(c.mismatches.some(m=>m.ref==="R23"&&m.kind==="schematic-only"));
assert.ok(!c.mismatches.some(m=>["#PWR01","U9","LOGO1"].includes(m.ref)));

// Schematic and board differences, and a board-sourced BOM.
const p2=WaffleParts.example();
p2.documents[0].items.find(i=>i.ref==="R2").value="220 Ω";
const alt={...A.clone(p2.library.find(d=>d.id==="std-j3")),id:"fp-alt"};alt.footprint.name="Conn_Alt";p2.library.push(alt);
p2.documents[1].items.find(i=>i.ref==="J1").def="fp-alt";
p2.documents[1].items.push({...A.clone(p2.documents[1].items.find(i=>i.ref==="C1")),id:"b-C9",ref:"C9",link:"link-C9"});
assert.deepEqual(B.collect(p2).mismatches.map(m=>[m.ref,m.kind,m.schematic,m.board]),
  [["C9","board-only","","10 nF"],["J1","footprint","PinHeader_1×03_2.54mm","Conn_Alt"],["R2","comment","220 Ω","100 Ω"]]);
// Omission takes the kernel's first board, empty or not (Waffle.boardSelection). Explicit selectors never redirect to it.
{
  const q = WaffleParts.example(), [sheet, populated] = q.documents, empty = A.sheet("pcb", populated.id);
  q.documents.unshift(empty);
  const collect = board => B.collect(q, {source:"pcb", board});
  assert.equal(collect().board.id, empty.id);
  assert.equal(collect(populated.id).board.id, populated.id, "an ID beats a matching name");
  assert.equal(collect(empty.id).parts.length, 0);
  assert.throws(() => collect("removed"), /has no board/);
  empty.name = sheet.id;
  assert.throws(() => collect(sheet.id), /has no board/, "wrong-kind IDs are not names");
  empty.name = "Control";
  assert.equal(collect("CONTROL").board.id, empty.id);
  populated.name = "control";
  assert.equal(collect("control").board.id, populated.id, "exact spelling wins");
  assert.throws(() => collect("CONTROL"), /ambiguous/i);
  populated.name = empty.name;
  assert.throws(() => collect("Control"), /ambiguous/i);
}
// A second board implementing its own sheet: each board is compared with the sheets it implements
// (board.sync.scope, Waffle.boardSheets), so neither lists the other's parts as schematic-only.
{
  require("../../app/kernel/model/hierarchy.js");
  const q=WaffleParts.example(),[main,board]=q.documents,cart=A.sheet("schematic","Cartridge"),board2=A.sheet("pcb","Cartridge board");
  q.documents.push(cart,board2);
  const part={...A.clone(main.items.find(i=>i.ref==="C1")),id:"s-C7",ref:"C7",link:"link-C7"};
  cart.items.push(part);board2.items.push({...A.clone(board.items.find(i=>i.ref==="C1")),id:"b-C7",ref:"C7",link:"link-C7"});
  const differences=b=>B.collect(q,{board:b.id}).mismatches.map(m=>[m.ref,m.kind]);
  assert.deepEqual(differences(board),[],"boards without a stored scope share the sheets (Waffle.boardExpects)");
  cart.items.push({...A.clone(part),id:"s-C8",ref:"C8",link:"link-C8"});
  assert.deepEqual([differences(board),differences(board2)],[[["C8","schematic-only"]],[["C8","schematic-only"]]],"a part neither board holds is listed on both");
  cart.items.pop();
  board.sync={scope:[main.id]};board2.sync={scope:[cart.id]};
  assert.deepEqual(differences(board),[],"each board is compared with its own sheet");
  assert.deepEqual(differences(board2),[]);
  delete board.sync;
  assert.deepEqual(differences(board),[],"an unscoped board leaves out the sheet the other board claims");
}
p2.library.find(d=>d.id==="std-r").description="Chip resistor";
c=B.collect(p2,{source:"pcb"});rows=B.build(c);
assert.equal(c.source,"pcb");
const lineFor=ref=>rows.find(r=>r.refs.includes(ref)).values;
assert.equal(lineFor("R2").comment,"100 Ω");assert.equal(lineFor("R2").description,"Chip resistor");
assert.equal(lineFor("J1").footprint,"Conn_Alt");assert.equal(lineFor("C1").designator,"C1, C9");

// Multi-part components spread across sheets count once.
const p3=WaffleParts.example(),power=A.sheet("schematic","Power");
p3.documents.splice(1,0,power);
power.items.push({...A.clone(p3.documents[0].items.find(i=>i.ref==="U1")),id:"s-U1b"});
c=B.collect(p3);
assert.equal(c.parts.length,7);assert.deepEqual(c.notes,[]);
assert.equal(B.build(c).find(r=>r.refs.includes("U1")).values.document,"Analog front end, Power");
power.items[0].value="Other";assert.equal(B.collect(p3).notes.length,1);

// CSV: UTF-8 byte order mark, RFC 4180 quoting, CRLF and formula guard.
const r0={title:"Bill of Materials",project:"Demo",source:"Schematic · 1 sheet",date:"2026-11-18",created:"2026-11-18T10:00:00Z",
  totalParts:3,lineCount:2,excluded:1,titleBlock:true,
  columns:[{key:"line",label:"Line #",numeric:true},{key:"comment",label:"Comment"},{key:"designator",label:"Designator"},{key:"quantity",label:"Quantity",numeric:true}],
  rows:[[1,'Cap "X7R", 50V',"C1, C3-C5",4],[2,"=SUM(A1)\nline2","R1",1],[3,"-5V rail","R2",1],[4,"-12"," pad ",1]]};
const text=B.csv(r0),lines=text.slice(1).split("\r\n");
assert.equal(text.charCodeAt(0),0xfeff);assert.ok(text.endsWith("\r\n"));
assert.deepEqual(lines.slice(0,8),["Bill of Materials","Project,Demo","Source,Schematic · 1 sheet","Date,2026-11-18","Total parts,3","Excluded,1","","Line #,Comment,Designator,Quantity"]);
assert.equal(lines[8],'1,"Cap ""X7R"", 50V","C1, C3-C5",4');
assert.ok(text.includes('2,"\'=SUM(A1)\nline2",R1,1'));
assert.ok(lines.includes("3,'-5V rail,R2,1"));assert.ok(lines.includes('4,-12," pad ",1'));
assert.equal(B.csv({...r0,titleBlock:false},{bom:false}).split("\r\n")[0],"Line #,Comment,Designator,Quantity");

// A minimal XML well-formedness check and an independent stored-ZIP reader.
function wellFormed(src){
  let i=0,roots=0;const stack=[],name=/[A-Za-z_:][\w.:-]*/y;
  const fail=m=>{throw Error(m+" at "+i);};
  const read=()=>{name.lastIndex=i;const m=name.exec(src);if(!m)fail("name");i=name.lastIndex;return m[0];};
  const ws=()=>{while(/\s/.test(src[i]||""))i++;};
  const text=t=>{if(/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(t)||t.includes("<")||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t))fail("text");};
  if(src.startsWith("<?xml"))i=src.indexOf("?>")+2;
  while(i<src.length){
    const lt=src.indexOf("<",i),chunk=lt<0?src.slice(i):src.slice(i,lt);
    if(!stack.length&&chunk.trim())fail("text outside root");
    text(chunk);if(lt<0)break;i=lt+1;
    if(src[i]==="/"){i++;const n=read();ws();if(src[i++]!==">"||stack.pop()!==n)fail("close "+n);continue;}
    const n=read(),attrs=new Set();
    for(;;){
      ws();
      if(src.startsWith("/>",i)){i+=2;if(!stack.length)roots++;break;}
      if(src[i]===">"){i++;if(!stack.length)roots++;stack.push(n);break;}
      const a=read();if(attrs.has(a))fail("duplicate "+a);attrs.add(a);ws();if(src[i++]!=="=")fail("=");ws();
      const q=src[i];if(q!=='"'&&q!=="'")fail("quote");const e=src.indexOf(q,i+1);if(e<0)fail("attr");text(src.slice(i+1,e));i=e+1;
    }
  }
  if(stack.length||roots!==1)fail("structure");
  return true;
}
const table=[];for(let n=0;n<256;n++){let x=n;for(let k=0;k<8;k++)x=x&1?0xedb88320^(x>>>1):x>>>1;table[n]=x>>>0;}
const crc=b=>{let x=0xffffffff;for(const v of b)x=table[(x^v)&255]^(x>>>8);return (x^0xffffffff)>>>0;};
function unzip(bytes){
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),utf8=new TextDecoder("utf-8",{fatal:true});
  let e=bytes.length-22;while(e>=0&&v.getUint32(e,true)!==0x06054b50)e--;
  assert.ok(e>=0,"end of central directory");
  const count=v.getUint16(e+10,true),size=v.getUint32(e+12,true),start=v.getUint32(e+16,true);
  assert.equal(start+size,e);
  const out=new Map();let at=start;
  for(let k=0;k<count;k++){
    assert.equal(v.getUint32(at,true),0x02014b50);
    const method=v.getUint16(at+10,true),sum=v.getUint32(at+16,true),packed=v.getUint32(at+20,true),plain=v.getUint32(at+24,true);
    const nl=v.getUint16(at+28,true),xl=v.getUint16(at+30,true),cl=v.getUint16(at+32,true),off=v.getUint32(at+42,true);
    const name=utf8.decode(bytes.subarray(at+46,at+46+nl));
    assert.equal(v.getUint32(off,true),0x04034b50);assert.equal(method,0);assert.equal(packed,plain);
    const lnl=v.getUint16(off+26,true),lxl=v.getUint16(off+28,true);
    assert.equal(utf8.decode(bytes.subarray(off+30,off+30+lnl)),name);
    const data=bytes.subarray(off+30+lnl+lxl,off+30+lnl+lxl+packed);
    assert.equal(crc(data),sum,"CRC of "+name);
    out.set(name,utf8.decode(data));at+=46+nl+xl+cl;
  }
  return out;
}

// XLSX: every part is well formed, Quantity is numeric and the header is bold.
const files=B.xlsxFiles(r0);
assert.deepEqual(files.map(f=>f.name),["[Content_Types].xml","_rels/.rels","docProps/core.xml","xl/workbook.xml","xl/_rels/workbook.xml.rels","xl/styles.xml","xl/worksheets/sheet1.xml"]);
for(const f of files)assert.ok(wellFormed(f.data),f.name);
const parts=unzip(B.xlsx(r0)),sheet=parts.get("xl/worksheets/sheet1.xml");
assert.deepEqual([...parts.keys()],files.map(f=>f.name));
assert.ok(sheet.includes('<c r="D9"><v>4</v></c>'));
assert.ok(sheet.includes('<c r="A8" s="1" t="inlineStr"><is><t xml:space="preserve">Line #</t></is></c>'));
assert.ok(sheet.includes("Cap &quot;X7R&quot;, 50V"));
assert.ok(sheet.includes("=SUM(A1)\nline2")&&!sheet.includes("'=SUM"));
assert.ok(sheet.includes('<pane ySplit="8" topLeftCell="A9" activePane="bottomLeft" state="frozen"/>'));
assert.ok(sheet.includes('<autoFilter ref="A8:D12"/>'));
assert.ok(parts.get("xl/workbook.xml").includes("'Bill of materials'!$A$8:$D$12"));
assert.ok(parts.get("xl/styles.xml").includes('<font><b/><sz val="11"/>'));
const nasty={...r0,project:"A&B <x>",rows:[[1,"bad\u0001char \ud800 lone & <tag> 😀 Ω","R1",1]]};
for(const f of B.xlsxFiles(nasty))assert.ok(wellFormed(f.data),f.name);
assert.ok(unzip(B.xlsx(nasty)).get("xl/worksheets/sheet1.xml").includes("badchar  lone &amp; &lt;tag&gt; 😀 Ω"));
const plain=B.xlsxFiles({...r0,titleBlock:false}).find(f=>f.name.endsWith("sheet1.xml")).data;
assert.ok(plain.includes('<row r="1"><c r="A1" s="1"')&&plain.includes('<autoFilter ref="A1:D5"/>'));

// Reports from the project.
const rep=B.report(p,{date:"2026-11-18",created:"2026-11-18T00:00:00Z"});
assert.deepEqual(rep.columns.map(x=>x.label),["Line #","Comment","Description","Designator","Footprint","LibRef","Quantity"]);
assert.equal(rep.totalParts,14);assert.equal(rep.excluded,7);
assert.ok(rep.rows.every(r=>typeof r[0]==="number"&&typeof r[6]==="number"));
for(const [name,xml] of unzip(B.xlsx(rep)))assert.ok(wellFormed(xml),name);
const custom=B.report(p,{columns:["designator","p:MANUFACTURER PART NUMBER","quantity","bogus"],groupBy:["comment","footprint","p:MANUFACTURER PART NUMBER"]});
assert.deepEqual(custom.columns.map(x=>x.key),["designator","p:MANUFACTURER PART NUMBER","quantity"]);
assert.ok(custom.rows.some(r=>r[0]==="R23, R24"&&r[1]==="RC0603FR-0710KL"&&r[2]===2));

// The export header row of every column is the stored file format, whatever the screen calls the column: the CSV,
// the JLC-style CSV, the HTML table and the XLSX sheet all write main's names.
{
  const HEADERS=["Line #","Status","Comment","Description","Designator","Footprint","LibRef","Quantity","Manufacturer","Manufacturer Part Number","Part Choices",
    "Alternates","Supplier","Supplier Part Number","Stock","Unit Price","Lifecycle","DNP","Document"];
  const every=B.report(p,{columns:B.columns(B.collect(p)).filter(c=>!c.param).map(c=>c.key),titleBlock:false,date:"2026-11-18",created:"2026-11-18T00:00:00Z"});
  assert.deepEqual(every.columns.map(c=>c.label),HEADERS,"the report carries every column's export header");
  assert.deepEqual(B.columns(B.collect(p)).filter(c=>c.header).map(c=>c.label),["Manufacturer part number","Part choices","Supplier part number","Unit price"],"the screen names differ only where the header says");
  const csvHead=text=>text.replace(/^\uFEFF/,"").split("\r\n")[0];
  assert.equal(csvHead(B.csv(every)),HEADERS.join(","),"CSV header row");
  assert.equal(csvHead(B.csv(every,{bom:false})),HEADERS.join(","),"JLC-style CSV header row");
  assert.deepEqual([...B.html(every).matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map(m=>m[1].replace(/&amp;/g,"&")),HEADERS,"HTML header row");
  const sheet=B.xlsxFiles(every).find(f=>f.name.endsWith("sheet1.xml")).data,firstRow=/<row r="1">(.*?)<\/row>/.exec(sheet)[1];
  assert.deepEqual([...firstRow.matchAll(/<t xml:space="preserve">([^<]*)<\/t>/g)].map(m=>m[1].replace(/&amp;/g,"&")),HEADERS,"XLSX header row");
}

// HTML and file names.
const page=B.html(nasty);
assert.ok(page.startsWith("<!doctype html>")&&page.includes("A&amp;B &lt;x&gt;")&&page.includes('<td class="num">1</td>')&&!page.includes("<tag>"));
assert.equal(B.fileName("My: Project?","csv"),"My- Project--BOM.csv");

// An empty project.
const empty=B.collect(A.project("Empty",[]));
assert.deepEqual([empty.parts.length,empty.excluded.length,B.build(empty).length],[0,0,0]);
for(const f of B.xlsxFiles(B.report(A.project("Empty",[]))))assert.ok(wellFormed(f.data),f.name);

// ------------------------------------------------------------ BOM editor data layer
{
  const q=WaffleParts.example(),[qs,qb]=q.documents;
  const pair=(ref,base,value,params,extra={})=>{
    const s={...A.clone(qs.items.find(i=>i.ref===base)),id:"s-"+ref,ref,link:"link-"+ref,value,...extra};if(params)s.parameters=params;
    qs.items.push(s);qb.items.push({...A.clone(qb.items.find(i=>i.ref===base)),id:"b-"+ref,ref,link:"link-"+ref,value});return s;};
  pair("R3","R1","10 kΩ",{"Manufacturer Part Number":"RC0603FR-0710KL",Manufacturer:"Yageo"});
  pair("R4","R1","10 kΩ",{"Manufacturer Part Number":"ERJ-3EKF1002V",Manufacturer:"Panasonic"});
  pair("R5","R1","10 kΩ",null,{dnp:true});
  let c=B.collect(q);
  assert.equal(c.dnp.length,1);assert.equal(c.parts.find(e=>e.ref==="R3").mpn,"RC0603FR-0710KL");
  // Default grouping is value + footprint + MPN: three 10 kΩ lines.
  let rows=B.build(c);
  assert.deepEqual(B.defaults.groupBy,["comment","footprint","mpn"]);
  assert.equal(rows.filter(r=>r.values.comment==="10 kΩ").length,3);
  assert.ok(rows.find(r=>r.refs.includes("R1")).status.includes("missing-mpn"));
  assert.ok(!rows.find(r=>r.refs.includes("R3")).status.includes("missing-mpn"));
  // Grouping by comment only flags the mixed-MPN line as unbalanced.
  const merged=B.build(c,{groupBy:["comment","footprint"]}).find(r=>r.values.comment==="10 kΩ");
  assert.ok(merged.status.includes("unbalanced"));assert.equal(merged.values.status.includes("Unbalanced"),true);
  // DNP visibility: DNP parts get their own line, never merged with fitted parts.
  rows=B.build(c,{showDnp:true});
  const dl=rows.find(r=>r.refs.includes("R5"));assert.ok(dl.dnp&&dl.refs.length===1&&dl.values.dnp==="DNP");
  // Duplicate designators.
  pair("R1","R1","22 kΩ");
  assert.ok(B.build(B.collect(q)).some(r=>r.status.includes("duplicate")));
  qs.items.pop();qb.items.pop();c=B.collect(q);
  // Multi-key sort: quantity descending, then comment.
  rows=B.build(c,{groupBy:["comment"],sort:[{key:"quantity",dir:-1},{key:"comment",dir:1}]});
  assert.equal(rows[0].values.comment,"10 kΩ");assert.deepEqual(rows.slice(1,3).map(r=>r.values.comment),["10 nF","100 nF"]);
  // Search and per-column filters ("=" exact, "!" excludes).
  rows=B.build(c);
  assert.equal(B.filterRows(rows,{filters:{comment:"10 k"}}).length,3);
  assert.equal(B.filterRows(rows,{filters:{comment:"=10 nF"}}).length,1);
  assert.ok(B.filterRows(rows,{filters:{comment:"!10"}}).every(r=>!r.values.comment.includes("10")));
  assert.equal(B.filterRows(rows,{query:"panasonic"},["mpn","manufacturer"]).length,1);
  assert.equal(B.filterRows(rows,{filters:{designator:"R3"}}).length,1);
  // Supplier solutions feed stock, price, lifecycle and status.
  const solutions=new Map([["RC0603FR-0710KL",{supplier:"Mouser",stock:3,unit:0.01,lifecycle:"nrnd"}]]);
  const sr=B.build(c,{solutions,boards:10}).find(r=>r.refs.includes("R3"));
  assert.deepEqual([sr.values.stock,sr.values.price,sr.values.lifecycle,sr.values.supplier],[3,0.01,"nrnd","Mouser"]);
  assert.ok(sr.status.includes("out-of-stock")&&sr.status.includes("nrnd"));
  // Inline edits: one plan, schematic and board copies, original key spelling.
  const r3=c.parts.find(e=>e.ref==="R3"),r1=c.parts.find(e=>e.ref==="R1");
  let ch=B.planEdit([r3],"mpn","RC0603FR-0710KL-X");
  assert.deepEqual(ch.map(x=>x.path),[["parameters","Manufacturer Part Number"]]);
  ch=B.planEdit([r1,r3],"comment","10k");assert.equal(ch.length,4);
  assert.equal(B.applyChanges(q,ch),4);
  assert.equal(qb.items.find(i=>i.ref==="R1").value,"10k");
  assert.throws(()=>B.applyChanges(q,ch),"stale plans refuse");
  ch=B.planEdit([B.collect(q).parts.find(e=>e.ref==="R1")],"mpn","CRCW060310K0FKEA");
  assert.deepEqual(ch[0].path,["parameters","Manufacturer Part Number"]);assert.equal(ch[0].before,undefined);
  B.applyChanges(q,ch);assert.equal(B.collect(q).parts.find(e=>e.ref==="R1").mpn,"CRCW060310K0FKEA");
  ch=B.planEdit([B.collect(q).parts.find(e=>e.ref==="R1")],"description","Pull-up");B.applyChanges(q,ch);
  assert.equal(B.collect(q).parts.find(e=>e.ref==="R1").description,"Pull-up");
  ch=B.planEdit([B.collect(q).parts.find(e=>e.ref==="R1")],"dnp","DNP");B.applyChanges(q,ch);
  assert.ok(B.collect(q).dnp.some(e=>e.ref==="R1"));
  ch=B.planEdit(B.collect(q).dnp.filter(e=>e.ref==="R1"),"dnp","");B.applyChanges(q,ch);
  assert.ok(B.collect(q).parts.some(e=>e.ref==="R1"));
  assert.throws(()=>B.planEdit([r1],"quantity","3"));
  assert.ok(B.editable("p:MANUFACTURER")&&!B.editable("designator"));
  A.validate(q);
  // Named views are stored in the project and drive reports.
  assert.throws(()=>B.saveView(q,{name:" "}));
  B.saveView(q,{name:"Purchasing",columns:["designator","mpn","quantity","bogus"],sort:[{key:"quantity",dir:-1}],filters:{mpn:"!"},widths:{mpn:999999},pinned:1,groupBy:["mpn"]});
  assert.equal(q.bomViews.length,1);assert.equal(q.bomViews[0].widths.mpn,1200);
  B.saveView(q,{name:"purchasing",columns:["designator","mpn","quantity"],filters:{mpn:"!"},groupBy:["mpn"],sort:[{key:"quantity",dir:-1}]});
  assert.equal(q.bomViews.length,1,"names are case-insensitive");
  const vr=B.report(q,{view:"Purchasing"});
  assert.deepEqual(vr.columns.map(x=>x.key),["designator","mpn","quantity"]);
  assert.ok(vr.rows.every(r=>r[1]));assert.equal(vr.view,"purchasing");
  assert.deepEqual(B.report(q,{view:"Purchasing",columns:["designator"]}).columns.map(x=>x.key),["designator"],"explicit settings win");
  assert.throws(()=>B.report(q,{view:"Nope"}));
  A.validate(JSON.parse(JSON.stringify(q)));
  assert.ok(B.deleteView(q,"PURCHASING")&&!("bomViews" in q));
  // Clipboard text.
  assert.equal(B.tsv([["a","b\tc"],[1,'q"x']]),'a\t"b\tc"\n1\t"q""x"');
  // 2,000-line grid data: build + filter + sort stay interactive.
  const big=parts=>{
    const p=WaffleParts.example(),[gs,gb]=p.documents;
    for(let i=0;i<parts;i++){const k=i>>1,ref="R"+(100+i);
      const s={...A.clone(gs.items.find(x=>x.ref==="R1")),id:"s"+i,ref,value:(k%997+1)+"."+(k%10)+"k",link:"L"+i,parameters:{"Manufacturer Part Number":"MPN"+k}};
      gs.items.push(s);gb.items.push({...A.clone(gb.items.find(x=>x.ref==="R1")),id:"b"+i,ref,value:s.value,link:"L"+i});}
    return clock=>{
      let t=clock();const gc=B.collect(p),tc=clock()-t;
      t=clock();const grows=B.build(gc,{sort:[{key:"comment",dir:-1},{key:"quantity",dir:1}]}),tb=clock()-t;
      t=clock();const gf=B.filterRows(grows,{filters:{comment:"5."}}),tf=clock()-t;
      assert.ok(grows.length>=parts/2&&gf.length>0);
      return {lines:grows.length,tc,tb,tf,ms:tc+tb};
    };
  };
  // A cell edit in the grid re-collects and regroups the whole BOM (one undo step, then this): about 20 ms here for 4,000 parts.
  const {lines,tc,tb,tf}=checkThroughput(big(4000),"collect + build of 4,000 parts took",150,big(500));
  console.log("bench: "+lines+" lines · collect "+tc.toFixed(1)+" ms · build+sort "+tb.toFixed(1)+" ms · filter "+tf.toFixed(1)+" ms");
}
// What the BOM's edits declare to the undo journal: a cell edit names the parts it wrote (the list
// applyChanges fills), a saved or deleted view names project.bomViews. Each runs as the editor records it,
// with the journal's strict verification, then undo and redo (support/declared-edit.cjs).
{
  require("../../app/shared/encoding-crypto/uuid-v7.js");require("../../app/kernel/transactions/undo-store.js");
  const {declared}=require("../support/declared-edit.cjs"),VIEWS=[{fields:["bomViews"]}];
  const q=WaffleParts.example(),r1=()=>B.collect(q).parts.find(e=>e.ref==="R1");
  assert.ok(declared(q,t=>B.applyChanges(q,B.planEdit([r1()],"comment","10k 1%"),t),{label:"edit a BOM cell"})>0);
  declared(q,t=>B.applyChanges(q,B.planEdit([r1()],"mpn","CRCW060310K0FKEA"),t),{label:"set a part number"});
  assert.throws(()=>declared(q,()=>B.applyChanges(q,B.planEdit([r1()],"description","Pull-up")),{hint:VIEWS,label:"an incomplete declaration"}),/did not report/,"the parts a cell edit writes must be declared");
  declared(q,()=>B.saveView(q,{name:"Purchasing",columns:["designator","comment"]}),{hint:VIEWS,label:"save a BOM view"});
  declared(q,()=>B.saveView(q,{name:"Purchasing",columns:["designator"]}),{hint:VIEWS,label:"save over a BOM view"});
  declared(q,()=>B.deleteView(q,"Purchasing"),{hint:VIEWS,label:"delete a BOM view"});
}
// Saved views hold IDs. A removed ID refuses, as an output pinned to it does, even when it matches a variant's name.
{
  require("../../app/packages/editor-tools/variants.js");
  require("../../app/kernel/transactions/proposal.js");require("../../app/kernel/transactions/commit.js");require("../../app/kernel/transactions/headless-keeper.js"); require("../../mcp/headless.js");
  const q = WaffleParts.example(), u1 = q.documents[0].items.find(i => i.ref === "U1");
  q.variants = [{id:"one", name:"Lite", parts:{[u1.link]:{fitted:false}}}, {id:"two", name:"Pro"}];
  q.activeVariant = "two";
  B.saveView(q, {name:"Removed", variant:"Lite"});
  B.saveView(q, {name:"Pinned", variant:"one"});
  B.saveView(q, {name:"Base", variant:""});
  const call = (op, args, body) => JSON.parse(WaffleHeadless(JSON.stringify({op, args}), body).split("\n", 1)[0]);
  function check(project) {
    const before = JSON.stringify(project);
    assert.equal(call("load", {}, before).name, project.name);
    const message = "There is no assembly variant called Lite. Variants: Lite, Pro.";
    assert.throws(() => B.report(project, {view:"Removed"}), {message});
    assert.throws(() => call("bom", {view:"Removed"}), {message});
    for (const [args, variant, count] of [
      [{view:"Pinned"}, "Lite", 6], [{view:"Base"}, null, 7],
      [{view:"Removed", variant:"Lite"}, "Lite", 6], [{view:"Pinned", variant:null}, null, 7]
    ]) {
      const report = B.report(project, args), head = call("bom", args);
      assert.deepEqual([report.variant ?? null, report.totalParts], [variant, count]);
      assert.deepEqual([head.variant, head.total_parts], [variant, count]);
    }
    assert.equal(JSON.stringify(project), before);
  }
  check(q);
  check(require("../support/native-cad.cjs").nativeRoundTrip(q));
}
// Regressions (#4 live() after project rename/replace, #5 ResizeObserver + RAF cleanup on close). The dialog's frame,
// tabs and keys are the builder's (WaffleShell.dialog), stubbed here.
require("../support/async-suite.cjs")(async () => {
  const saved = {
    document: globalThis.document, Option: globalThis.Option, ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame,
    WaffleNavCommon: globalThis.WaffleNavCommon, WaffleUI: globalThis.WaffleUI, WaffleShell: globalThis.WaffleShell,
    WafflePartChoices: globalThis.WafflePartChoices, WaffleShortcut: globalThis.WaffleShortcut,
    WaffleBOMOptimiser: globalThis.WaffleBOMOptimiser, WaffleUIKit: globalThis.WaffleUIKit
  };
  let focused = null, roDisconnected = 0, nextRaf = 1;
  const scheduledRafs = [], cancelledRafs = [];
  const mkNode = (tag, text = "", cls = "") => {
    const n = {
      tag, className: cls, textContent: text == null ? "" : String(text), children: [], options: [],
      attrs: {}, dataset: {}, style: {}, hidden: false, open: false, value: "", checked: false,
      clientHeight: 200, clientWidth: 600, scrollTop: 0, scrollLeft: 0, isConnected: true,
      classList: {add(...xs) { n.className = [...new Set([...n.className.split(/\s+/).filter(Boolean), ...xs])].join(" "); },
        remove(...xs) { n.className = n.className.split(/\s+/).filter(c => c && !xs.includes(c)).join(" "); },
        toggle(c, on) { if (on) this.add(c); else this.remove(c); }},
      append(...xs) { for (const x of xs) if (x != null) { if (x.tag === "#frag") this.append(...x.children); else { if (typeof x === "object") x.parentElement = n; n.children.push(x); } } },
      insertBefore(x, ref) { const i = n.children.indexOf(ref); if (typeof x === "object") x.parentElement = n; if (i >= 0) n.children.splice(i, 0, x); else n.children.push(x); },
      replaceChildren(...xs) { n.children = []; this.append(...xs); },
      add(o) { n.options.push(o); if (n.options.length === 1 && !n.value) n.value = o.value; },
      setAttribute(k, v) { n.attrs[k] = String(v); }, removeAttribute(k) { delete n.attrs[k]; },
      addEventListener() {}, focus() { focused = n; }, remove() { n.isConnected = false; },
      showModal() { n.open = true; }, close() { n.open = false; n.onclose?.(); },
      getBoundingClientRect() { return {height: 24, width: 100, left: 0, top: 0}; },
      querySelector(sel) {
        const parts = sel.split(",").map(s => s.trim());
        const hit = x => parts.some(p => p.includes(".") ? (x.className || "").split(/\s+/).includes(p.split(".").pop()) : x.tag === p);
        return walk(n).find(hit) || null;
      },
      querySelectorAll(sel) {
        const parts = sel.split(",").map(s => s.trim());
        const hit = x => parts.some(p => p.includes(".") ? (x.className || "").split(/\s+/).includes(p.split(".").pop()) : x.tag === p);
        return walk(n).filter(hit);
      },
      get childElementCount() { return n.children.filter(x => typeof x === "object").length; }
    };
    return n;
  };
  const walk = n => typeof n !== "object" || !n ? [] : [n, ...(n.children || []).flatMap(walk)];
  try {
    globalThis.Option = function (text, value) { return {textContent: text, value}; };
    globalThis.document = {body: mkNode("body"), createDocumentFragment: () => mkNode("#frag"), createTextNode: t => String(t)};
    globalThis.ResizeObserver = class { observe() {} disconnect() { roDisconnected++; } };
    globalThis.requestAnimationFrame = () => { const id = nextRaf++; scheduledRafs.push(id); return id; };
    globalThis.cancelAnimationFrame = id => cancelledRafs.push(id);
    globalThis.WaffleNavCommon = {el: (tag, text, cls) => mkNode(tag, text, cls || "")};
    globalThis.WaffleUI = {searchField: input => input};
    let dialogOptions = null;
    globalThis.WaffleShell = {dialog(o) {
      dialogOptions = o;
      const d = mkNode("dialog"), title = mkNode("h2", o.title), status = mkNode("div", "", "ui-dialog-status"), text = mkNode("span", o.status, "ui-status-text");
      status.append(text);
      d.append(title, ...o.toolbar, ...o.body, ...o.footStart, status);
      d.update = () => d;
      d.open = true;
      d.close = () => { d.open = false; o.onClose?.(); };
      for (const a of o.actions) a.button = mkNode("button", a.label);
      return d;
    }};
    // The kit's builders: a node of their own, a checkbox row holding its box.
    globalThis.WaffleUIKit = new Proxy({toolbarField: (_, field) => field, checkbox(label, {onChange} = {}) {
      const row = mkNode("label", label, "ui-checkbox-row"), box = mkNode("input", "", "ui-checkbox");
      box.onchange = () => onChange?.(box.checked);
      row.append(box);
      return row;
    }}, {get: (k, name) => k[name] || (() => mkNode("div"))});
    globalThis.WafflePartChoices = {resolve: () => [], primary: () => null, formatSummary: () => "", formatAlternates: () => "", renderEditor() {}};
    globalThis.WaffleShortcut = {render: k => k};
    let liveProj = WaffleParts.example();
    // Populate >150 distinct lines so virtualised scroll windowing is active and gridWrap.onscroll queues scrollFrame.
    const schDoc = liveProj.documents.find(doc => doc.kind === "schematic");
    const basePart = schDoc.items.find(x => x.kind === "part");
    for (let i = 0; i < 160; i++) {
      schDoc.items.push({...A.clone(basePart), id: "p-scroll-" + i, ref: "R" + (200 + i), value: "V" + i + "R", link: "L-scroll-" + i});
    }
    globalThis.WaffleBOMOptimiser = {
      panel: () => ({element: mkNode("div"), update() {}, repaint() {}, report: () => B.report(liveProj)}),
      contentKey: () => "k", cachedAnalysis: () => null, analyseCached: () => ({}), hints: () => ({count: 0, lines: 0, list: [], byPart: new Map()}),
      loadSettings: () => ({providers: {}, quantity: 1}), providers: new Map()
    };
    let exportedName = "";
    const d = WaffleBOMUI.open({
      project: liveProj, currentProject: () => liveProj, doc: liveProj.documents[0],
      exportFile: async name => { exportedName = name; return true; }
    });
    const allNodes = walk(d);
    const title = allNodes.find(n => n.tag === "h2");
    const gridWrap = allNodes.find(n => (n.className || "").includes("ui-sheet-wrap"));
    const exporter = dialogOptions.actions.find(a => a.role === "primary");
    assert.ok(title && gridWrap && exporter);
    assert.equal(exporter.label, "Export…");
    assert.match(allNodes.find(n => (n.className || "").includes("ui-status-text")).textContent, /lines? · /, "the status counts the lines");

    // #4: live() project name flows to the title and export filename after project replacement.
    liveProj = {...A.clone(liveProj), name: "Renamed Board"};
    const dnpCheck = allNodes.find(n => n.id === "bom-show-dnp");
    assert.equal(scheduledRafs.length, 0, "no RAF queued before post-measure repaint");
    dnpCheck.checked = true; dnpCheck.onchange();
    assert.equal(scheduledRafs.length, 1, "measureFrame queued after repaint");
    const measureRafId = scheduledRafs[0];
    assert.equal(title.textContent, "Bill of materials · Renamed Board", "the title reads live() project name");
    assert.equal(await exporter.run(), false, "Export keeps the dialog open");
    assert.ok(exportedName.startsWith("Renamed Board"), "export filename reads live() project name");

    // A saved ID can disappear while the grid is open. Refreshing must not treat it as a name.
    liveProj.variants = [{id:"one", name:"Lite"}, {id:"two", name:"Pro"}];
    liveProj.activeVariant = "two";
    B.saveView(liveProj, {name:"Pinned", variant:"one"});
    const view = allNodes.find(n => n.attrs?.["aria-label"] === "BOM view");
    const variant = allNodes.find(n => n.attrs?.["aria-label"] === "Assembly variant");
    view.value = "Pinned"; view.onchange();
    assert.equal(variant.value, "one");
    liveProj.variants[0] = {id:"other", name:"one"};
    variant.onchange();
    assert.equal(variant.value, "two");

    // #5: closing the dialog disconnects ResizeObserver and cancels both measureFrame and scrollFrame.
    const rafsBeforeScroll = scheduledRafs.length;
    gridWrap.scrollTop = 3000;
    gridWrap.onscroll();
    assert.equal(scheduledRafs.length, rafsBeforeScroll + 1, "scrollFrame queued when scrolling past rendered window");
    const scrollRafId = scheduledRafs.at(-1);
    d.close();
    assert.equal(roDisconnected, 1, "ResizeObserver disconnected on dialog close");
    assert.deepEqual(cancelledRafs, [measureRafId, scrollRafId], "both measureFrame and scrollFrame cancelled on dialog close");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  }
  console.log("bom tests passed");
});
