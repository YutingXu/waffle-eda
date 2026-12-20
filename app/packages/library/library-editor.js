"use strict";

globalThis.WaffleLibraryEditor = (() => {
  const A=Waffle,lead=2.54;
  const padShapes=["round","rect","roundrect","octagon"];
  const round=n=>Number(n.toFixed(8));
  const path=(points,style,closed=false,fill=false)=>({kind:"path",points,style,closed,fill});
  const box=(x,y,r,b,style,fill=false)=>path([[x,y],[r,y],[r,b],[x,b]],style,true,fill);
  function number(value,label,positive=false){
    if((typeof value!=="number" && typeof value!=="string") || String(value).trim()==="")throw Error("Enter "+label+".");
    const n=Number(value);
    if(!Number.isFinite(n) || Math.abs(n)>=1e7 || positive&&n<=0)throw Error("Enter a valid "+label+".");
    return n;
  }
  function text(value,label,required=true){
    const t=String(value??"").trim();if((required&&!t)||/[\u0000-\u001f]/.test(t))throw Error("Enter "+label+".");
    return t;
  }
  function freshRow(rows){
    let n=1;const used=new Set(rows.map(r=>String(r.number)));while(used.has(String(n)))n++;
    const prior=rows.at(-1);
    return {number:String(n),name:"",side:prior?.side||"Left",y:prior?round((Number(prior.y)||0)+2.54):0,
      px:prior&&Number.isFinite(Number(prior.px))?Number(prior.px):0,py:prior?round((Number(prior.py)||0)+2.54):0,
      w:prior?.w??1.6,h:prior?.h??1.6,drill:prior?.drill??.8,shape:prior?"round":"rect"};
  }
  function draft(source,library=[]){
    let rows=[],name=source?source.name+" copy":"";
    if(source){
      let i=2;const names=new Set(library.map(d=>d.name));
      while(names.has(name))name=source.name+" copy "+i++;
    }
    const custom=source?.pinLayout?.version===1;
    if(custom){
      const pads=new Map(source.footprint?.pads?.map(p=>[p.number,p]));
      rows=(source.symbol?.pins||[]).map(p=>{
        const pad=pads.get(p.number);if(!pad)throw Error("The source has no matching pad for pin "+p.number+".");
        return {number:p.number,name:p.name||"",side:p.x<0?"Left":"Right",y:p.y,px:pad.x,py:pad.y,w:pad.w,h:pad.h,shape:pad.shape,drill:pad.drill||0};
      });
    }else if(!source){rows.push(freshRow(rows));rows.push(freshRow(rows));}
    return {id:A.id(),source,custom:!source||custom,name,prefix:source?.prefix||"J",value:source?.value||"",state:"draft",footprint:source?.footprint?.name||"Custom footprint",activeFootprint:source?.activeFootprint||source?.footprint?.name||"",width:custom?source.pinLayout.bodyWidth:12.7,rows};
  }
  function build(d){
    const name=text(d.name,"a component name"),prefix=text(d.prefix,"a designator prefix"),value=text(d.value,"a value",false);
    if(!/^[A-Za-z][A-Za-z0-9_-]*$/.test(prefix))throw Error("Use a designator prefix beginning with a letter.");
    const footprint=d.custom||d.source?.footprint?text(d.footprint,"a footprint name"):null;
    const S=globalThis.WaffleLibraryStore;
    const states=S?.LIFECYCLE_STATES||["draft","review","released","deprecated","obsolete"];
    const state=d.state==null?"draft":String(d.state).trim().toLowerCase();
    if(!states.includes(state))throw Error("Choose a valid lifecycle state.");
    if(!d.custom){
      const copy=A.clone(d.source);Object.assign(copy,{id:d.id,name,prefix,value,state});
      if(d.activeFootprint && Array.isArray(copy.footprints) && copy.footprints.length){
        const hit=copy.footprints.find(f=>String(f?.name||"").trim().toUpperCase()===String(d.activeFootprint).trim().toUpperCase());
        if(hit){copy.footprint=A.clone(hit);copy.activeFootprint=hit.name;copy.footprintName=hit.name;}
      }
      const prevName=copy.footprint?.name;
      if(copy.footprint)copy.footprint.name=footprint;
      if(copy.footprintName&&copy.footprint)copy.footprintName=footprint;
      if(copy.activeFootprint&&copy.footprint)copy.activeFootprint=footprint;
      if(Array.isArray(copy.footprints)&&copy.footprint){
        const idx=copy.footprints.findIndex(f=>String(f?.name||"").trim().toUpperCase()===String(prevName||"").trim().toUpperCase());
        if(idx>=0)copy.footprints[idx]={...copy.footprints[idx],name:footprint};
      }
      if(state==="released"&&S?.canTransition){const chk=S.canTransition(copy,"released");if(!chk.ok)throw Error(chk.errors[0]);}
      return copy;
    }
    if(!d.rows.length)throw Error("Add at least one electrical pin.");
    const width=number(d.width,"symbol body width",true),half=width/2;
    const pins=[],pads=[],art=[],numbers=new Set(),tips=new Set(),centres=new Set();
    let top=Infinity,bottom=-Infinity,left=Infinity,right=-Infinity,padTop=Infinity,padBottom=-Infinity;
    for(const [i,r] of d.rows.entries()){
      const label="pin "+(i+1),num=text(r.number,"a number for "+label),pinName=text(r.name,"a name for "+label,false);
      if(["__proto__","constructor","prototype"].includes(num))throw Error("Choose a different pin number for "+label+".");
      if(numbers.has(num))throw Error("Pin "+num+" appears twice. Give each pin its own number.");
      numbers.add(num);
      if(!["Left","Right"].includes(r.side))throw Error("Choose a symbol side for pin "+num+".");
      const y=number(r.y,"symbol Y for pin "+num),sign=r.side==="Left"?-1:1,edge=half*sign,x=round((half+lead)*sign);
      const xy=[x,y],tip=A.pointKey(xy);
      if(tips.has(tip))throw Error("Two pins share a symbol connection point. Change the side or Y of pin "+num+".");tips.add(tip);
      pins.push({number:num,name:pinName,x,y});art.push(path([xy,[edge,y]],"body"));
      art.push({kind:"text",text:num,x:(x+edge)/2,y:y-.22,size:.85,align:"center",style:"body"});
      if(pinName)art.push({kind:"text",text:pinName,x:edge-sign*.54,y:y+.42,size:1.15,align:sign<0?"left":"right",style:"body"});
      top=Math.min(top,y);bottom=Math.max(bottom,y);
      const px=number(r.px,"pad X for "+num),py=number(r.py,"pad Y for "+num),w=number(r.w,"pad width for "+num,true),h=number(r.h,"pad height for "+num,true),drill=number(r.drill,"drill for "+num);
      if(drill<0 || drill>=Math.min(w,h))throw Error("Pad "+num+" needs a drill smaller than its copper, or zero for SMD.");
      if(!padShapes.includes(r.shape))throw Error("Choose a pad shape for "+num+".");
      const centre=A.pointKey([px,py]);if(centres.has(centre))throw Error("Two pads share a centre. Change the position of pad "+num+".");centres.add(centre);
      pads.push({number:num,x:px,y:py,w,h,drill,shape:r.shape,angle:0,...(drill>0?{layer:"Multi",plated:true}:{})});
      left=Math.min(left,px-w/2);right=Math.max(right,px+w/2);padTop=Math.min(padTop,py-h/2);padBottom=Math.max(padBottom,py+h/2);
    }
    const symbol={pins,shapes:[box(-half,round(top-1.5),half,round(bottom+1.5),"body",true),...art]};
    // The footprint outline indicates the pad field. Body/package dimensions can differ.
    const shapes=[box(round(left-.4),round(padTop-.4),round(right+.4),round(padBottom+.4),"silk")];
    const built={id:d.id,name,prefix,value,state,category:"Project components",pinLayout:{version:1,bodyWidth:width},symbol,footprint:{name:footprint,pads,shapes}};
    if(state==="released"&&S?.canTransition){const chk=S.canTransition(built,"released");if(!chk.ok)throw Error(chk.errors[0]);}
    return built;
  }
  // New component: a rail of fields beside the Symbol / Footprint preview and, for a new pin-mapped component, its pin
  // or pad table. One size and frame for every source and view.
  async function open({library,target,commit}){
    const K=await WaffleLazy.need("WaffleUIKit");
    const el=(tag,t,cls)=>WaffleNavCommon.el(tag, t, cls);
    let source=null,d=draft(null),tab="schematic",page=0,frame=0,dlg=null;
    const drafts=new Map(),size=12;
    const rail=el("div",null,"ui-workspace-controls"),stage=el("div",null,"ui-workspace-stage"),region=el("div");
    const preview=el("canvas"),well=el("div",null,"ui-cad-well le-well");well.append(preview);
    const views=K.tabs([["schematic","Symbol"],["pcb","Footprint"]],{value:tab,label:"View",onChange:activate});
    stage.append(views,well,region);
    const status=text=>dlg?.update({status:text&&K.statusLine(text,{tone:"danger"})});
    // The rail shows millimetres inside its fields. The pad grid has five narrow decimal columns.
    /** @param {any} value @param {(v:string)=>void} write @param {{label?:string, unit?:string, number?:boolean, short?:boolean}} [o] */
    const entry=(value,write,{label,unit,number,short}={})=>{
      const node=K.field({type:unit?"number":"text",value,label,unit,short,onInput:v=>{write(v);schedule();}});
      // A cell's number is a decimal text field: no spin buttons take its narrow column.
      if(unit){const input=node.querySelector("input");input.step="any";input.dataset.numericUnit="mm";}
      if(number){node.inputMode="decimal";node.dataset.numericUnit="mm";}
      return node;
    };
    const options=(values,current,write,label)=>K.select(values,{value:current,label,onChange:v=>{write(v);schedule();}});
    const start=K.select([["","New pin-mapped component"],...library.map(v=>[v.id,v.name])],{value:"",label:"Start from"});
    start.onchange=()=>{
      const choice=library.find(v=>v.id===start.value);
      drafts.set(source?.id||"",d);
      try{d=drafts.get(choice?.id||"")||draft(choice,library);source=choice;tab=choice?.footprint&&!choice?.symbol?"pcb":"schematic";page=0;render();}
      catch(e){start.value=source?.id||"";status(e.message);}
    };
    function schedule(){if(!frame)frame=requestAnimationFrame(()=>{frame=0;paint();});}
    function paint(){
      if(!dlg?.isConnected)return;
      try{
        const def=d.custom?build({...d,name:d.name.trim()||"Component"}):source && d.activeFootprint && Array.isArray(source.footprints) ? {...source,footprint:A.resolveFootprint(source,{footprintName:d.activeFootprint})} : source;
        if(A.geometries(def,tab)){well.hidden=false;WaffleCanvas.preview(preview,def,tab);}else well.hidden=true;
        status("");
      }catch(error){well.hidden=true;status(error.message);}
    }
    function activate(kind){tab=kind;views.select(kind);renderBody();schedule();}
    // The pin table (Symbol) or the pad table (Footprint), twelve rows a page, each row removable.
    function renderBody(){
      if(tab==="pcb")delete well.dataset.face;else well.dataset.face="paper";
      preview.setAttribute("aria-label",tab==="pcb"?"Footprint preview":"Symbol preview");
      if(!d.custom){region.replaceChildren(el("p","This copy keeps the existing pin, pad and drawing geometry."));return;}
      const sym=tab==="schematic",table=el("table",null,"ui-table "+(sym?"le-pins":"le-pads")),head=el("thead"),headRow=el("tr"),body=el("tbody");
      if(!sym)table.dataset.tight="";
      const columns=sym?["Pin / pad","Signal","Side","Y",""]:["Pad","X","Y","Width","Height","Drill","Shape",""];
      for(const c of columns){const th=el("th",c);th.scope="col";if(c==="Drill")th.title="Use zero for a surface-mount pad";headRow.append(th);}
      head.append(headRow);table.append(head,body);
      page=Math.max(0,Math.min(page,Math.ceil(d.rows.length/size)-1));const first=page*size;
      for(let i=first;i<Math.min(first+size,d.rows.length);i++){
        const r=d.rows[i],tr=el("tr");
        const cell=n=>{const td=el("td");td.append(n);tr.append(td);return td;};
        const mm=(key,lbl)=>entry(r[key],v=>r[key]=v,{label:lbl+" "+(i+1),number:true});
        if(sym){
          cell(entry(r.number,v=>r.number=v,{label:"Pin number "+(i+1)}));cell(entry(r.name,v=>r.name=v,{label:"Pin name "+(i+1)}));
          cell(options(["Left","Right"],r.side,v=>r.side=v,"Pin side "+(i+1)));cell(mm("y","Pin Y"));
        }else{
          cell(r.number);for(const [k,l] of [["px","Pad X"],["py","Pad Y"],["w","Pad width"],["h","Pad height"],["drill","Pad drill"]])cell(mm(k,l));
          cell(options(padShapes,r.shape,v=>r.shape=v,"Pad shape "+(i+1)));
        }
        const actions=el("span",null,"ui-row-actions");actions.dataset.reveal="";
        actions.append(K.iconButton("delete","Remove pin and pad "+(i+1),{size:"sm",run:()=>{d.rows.splice(i,1);renderBody();schedule();}}));
        cell(actions);body.append(tr);
      }
      const add=K.button("Add pin",{variant:"quiet",size:"sm",run:()=>{d.rows.push(freshRow(d.rows));page=Math.floor((d.rows.length-1)/size);renderBody();schedule();}});
      const pages=Math.ceil(d.rows.length/size),pager=pages>1?K.pager({index:page,count:pages,label:sym?"Pins":"Pads",onStep:delta=>{page=Math.max(0,Math.min(pages-1,page+delta));renderBody();}}):null;
      pager?.set(page,pages,(first+1)+"–"+Math.min(first+size,d.rows.length)+" / "+d.rows.length);
      // Geometry is in millimetres: main's marker. The library's unit inside a cell's field leaves the number 0 to 7 px
      // in these columns (five numbers, Shape and the row action share the 458 px stage), so the marker stays.
      const unit=el("span","mm","le-unit");unit.title="Geometry is measured in millimetres";
      region.replaceChildren(K.section(sym?"Pins":"Pads",{actions:[unit,add]},table,...(pager?[pager]:[])));
    }
    const placeAction={label:"Add and place",run:()=>save(true)};
    function syncPlace(){
      const b=placeAction.button,obsolete=(d.state||"draft")==="obsolete";
      b.hidden=!d.custom&&!A.geometries(source,target);b.disabled=obsolete;b.title=obsolete?"Obsolete components cannot be placed.":"";
    }
    function render(){
      start.value=source?.id||"";
      const S=globalThis.WaffleLibraryStore;
      const lifeStates=S?.LIFECYCLE_STATES||["draft","review","released","deprecated","obsolete"];
      const lifeLabels=S?.LIFECYCLE_LABELS||{draft:"Draft",review:"In review",released:"Released",deprecated:"Deprecated",obsolete:"Obsolete"};
      const life=K.select(lifeStates.map(s=>[s,lifeLabels[s]||s]),{value:d.state||"draft",label:"Lifecycle",onChange:v=>{d.state=v;syncPlace();schedule();}});
      const rows=[K.propRow("Start from",start),K.propRow("Component name",entry(d.name,v=>d.name=v,{label:"Component name"})),
        K.propRow("Prefix",entry(d.prefix,v=>d.prefix=v,{label:"Prefix",short:true})),K.propRow("Default value",entry(d.value,v=>d.value=v,{label:"Default value"})),
        K.propRow("Lifecycle",life)];
      const footprintName=entry(d.footprint,v=>d.footprint=v,{label:"Footprint name"});
      if(d.custom||source?.footprint)rows.push(K.propRow("Footprint name",footprintName));
      const sourceFps=!d.custom && source ? A.footprintsOf(source) : [];
      if(sourceFps.length>1)rows.push(K.propRow("Active footprint",options(sourceFps.map(f=>f.name),d.activeFootprint||sourceFps[0].name,v=>{d.activeFootprint=v;d.footprint=v;footprintName.value=v;},"Active footprint")));
      if(d.custom)rows.push(K.propRow("Body width",entry(d.width,v=>d.width=v,{label:"Body width",unit:"mm"})));
      const fields=el("div");fields.append(...rows);rail.replaceChildren(fields); // one group: the rows keep their own rhythm
      views.children[0].hidden=!d.custom&&!source?.symbol;views.children[1].hidden=!d.custom&&!source?.footprint;
      views.select(tab);
      syncPlace();renderBody();schedule();
    }
    function save(andPlace){
      try{
        const definition=build(d);
        if(andPlace&&definition.state==="obsolete")throw Error("Obsolete components cannot be placed.");
        const finish=commit(definition,andPlace);dlg.close();finish?.();
      }
      catch(error){status(error.message);return false;}
    }
    const body=el("div",null,"ui-split-workspace");body.append(rail,stage);
    dlg=WaffleShell.dialog({title:"New component",size:"large",height:620,labelWidth:120,body:[body],
      actions:[placeAction,{label:"Cancel",role:"dismiss"},{label:"Add to library",role:"primary",run:()=>save(false)}]});
    render();
    rail.querySelector('input[aria-label="Component name"]').focus(); // as on main: type the name first
  }
  return {open,draft,build,freshRow};
})();
