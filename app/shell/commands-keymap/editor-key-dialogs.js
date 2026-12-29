"use strict";

// The snap grid dialog is built on the command that opens it.
globalThis.WaffleEditorKeyDialogs = (() => {
  // Presets follow the document's display unit. The custom entry accepts any length with
  // an optional suffix (10mil, 0.25mm, 0.01in); bare numbers use the display unit.
  function gridPicker(current,customFirst,apply,opt={}){
    const U=globalThis.Waffle.units,unit=U.normal(opt.unit),kind=opt.kind||"pcb",board=kind==="pcb";
    const {min,max}=U.gridLimits(kind);
    const name=(board?"PCB":"Schematic")+" snap grid";
    // The title names the value, so the select has no caption (its accessible name says what it is).
    const step=document.createElement("select");step.className="ui-field";step.setAttribute("aria-label","Grid spacing");
    const sizes=U.presets(unit,board?"pcb":"schematic"), selected=sizes.findIndex(v=>Math.abs(v-current)<1e-9);
    if(selected<0)sizes.push(current);
    else sizes[selected]=current;
    for(const value of sizes.sort((a,b)=>a-b))step.add(new Option(U.format(value,unit),String(value)));
    step.add(new Option("Custom…","custom"));
    step.value=customFirst?"custom":String(current);
    // The unit stands in the field, as in every number field.
    const box=document.createElement("span"),custom=document.createElement("input"),suffix=document.createElement("span");box.className="ui-field-measure";suffix.className="ui-field-unit";suffix.textContent=unit;box.append(custom,suffix);
    custom.className="ui-field";custom.type="text";custom.inputMode="decimal";custom.autocomplete="off";custom.spellcheck=false;
    const shown=String(U.value(current,unit));
    custom.dataset.unit=unit;custom.value=shown;custom.setAttribute("aria-label","Custom grid spacing ("+unit+")");
    custom.placeholder=unit==="mil"?"e.g. 5, 2.5mil or 0.1mm":"e.g. 0.1, 0.05mm or 5mil";
    let entry, typed=false;
    globalThis.WaffleLazy?.numericField?.(custom,{unit,storageUnit:"mm",nanometres:true,min,max,target:opt.target,
      stage:value=>{entry=value;}});
    const note=document.createElement("p");note.className="ui-prop-error";note.setAttribute("role","alert");
    function mode(){box.hidden=step.value!=="custom";custom.disabled=box.hidden;note.textContent="";if(!box.hidden){custom.focus();custom.select();}}
    const refuse=text=>{note.textContent=text;custom.focus?.();return false;};
    // Apply keeps the dialog open (returns false) while the spacing is refused.
    function set(){
      const editing=step.value==="custom";
      if(editing && !typed && custom.value===shown)return;
      const value=editing?U.parse(custom.value,unit):Number(step.value);
      if(!Number.isFinite(value))return refuse("Enter a spacing such as "+(unit==="mil"?"5mil":"0.1mm")+".");
      if(!editing && value===current && (value<min || value>max))return;
      if(value<min)return refuse(board?"The snap grid must be at least "+U.format(min,unit)+".":"The snap grid must be at least 1mil (0.0254mm).");
      if(value>max)return refuse("This spacing is too large.");
      apply(value,editing ? entry : undefined);
    }
    custom.oninput=()=>{typed=true;note.textContent="";};
    step.onchange=mode;
    step.onkeydown=e=>{if(e.key.toLowerCase()==="g"&&!e.ctrlKey&&!e.metaKey&&!e.altKey){e.preventDefault();step.value="custom";mode();}};
    WaffleShell.dialog({title:name,size:"small",form:true,className:"keys-grid",body:[step,box,note],initialFocus:step,
      actions:[{label:"Cancel",role:"dismiss"},{label:"Apply",role:"primary",run:set}]});
    mode();
  }
  return {gridPicker};
})();
