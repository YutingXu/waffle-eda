"use strict";
globalThis.WaffleAI=(()=>{
  // Every proposal (version 1 component edits from mcp/server.py, version 2 guarded operations from the
  // headless MCP tools) is checked and applied by WaffleProposal: the same checked path WaffleAPI.settle uses.
  const P=()=>globalThis.WaffleProposal||(()=>{throw Error("Proposals are unavailable in this build.");})();
  const v2=proposal=>proposal?.format==="atrium-ai"&&proposal.version===2;
  const editorDrafts=new WeakMap();
  const stale=()=>Object.assign(Error("The project or AI permission changed. Generate a fresh proposal."),{code:"stale_source"});
  function editorDraft(proposal,project){
    const draft=editorDrafts.get(proposal);
    if(!draft||draft.project!==project||!draft.current())throw stale();
    return draft;
  }
  function freeze(value){
    if(value&&typeof value==="object"){for(const child of Object.values(value))freeze(child);Object.freeze(value);}
    return value;
  }
  const opDocId=op=>op.target==="document"?(op.op==="add"?op.value?.id:op.id):op.target==="item"?op.document:undefined;
  function bindEditorProposal(proposal,{host,project,revision,documentId,folder,current,savedDigest}){
    if(!current?.()||host.revision()!==revision||proposal.ops.some(op=>opDocId(op)!==documentId))throw stale();
    P().inspect(proposal,project,0);
    proposal.editor_source={projectId:project.id,documentId,revision};
    proposal.source_sha256=savedDigest??null;
    freeze(proposal);
    editorDrafts.set(proposal,{host,project,folder,current,savedDigest,reviewed:false});
  }
  function inspect(proposal,p,options){
    if(!proposal?.editor_source)return v2(proposal)?P().inspect(proposal,p,undefined,undefined,options):P().inspectV1(proposal,p);
    const draft=editorDraft(proposal,p), rows=P().inspect(proposal,p);
    draft.reviewed=true;
    return rows;
  }
  // ctx.live: the proposal was made from the open design, not from the saved folder, so it names no saved version: saving
  // beside it changes nothing, and what it changes is held against the open design.
  async function prepareFolderProposal(ctx,proposal){
    const session=ctx.folderProject,base=proposal.format2_base;
    if(session||base){
      if(!ctx.live){
        if(!session||!base||base.project_id!==ctx.project.id)throw Error("Open the saved project folder used to draft this proposal.");
        const version=await session.verifySavedVersion({purpose:"proposal"});
        if(version!==proposal.source_sha256)throw Error("The saved project changed. Generate a fresh proposal.");
      }
      await session.requireClosure({purpose:"proposal",assets:false});
      if(Array.isArray(proposal.ops)&&proposal.ops.some(P().revisionEdit))await session.revisionStore();
    }
    await P().ready(proposal,ctx.project);
    if(ctx.currentProject&&ctx.currentProject()!==ctx.project)throw Error("The open project changed. Review the proposal again.");
  }
  function requireWholeProposal(proposal,select){
    if(!P().mayChoose(proposal,select))
      throw Error("Apply this proposal as one change to keep the connected wires intact.");
  }
  async function applyEditorProposal(proposal,project,select){
    const draft=editorDraft(proposal,project);
    if(!draft.reviewed)throw Error("Review the proposal before applying it.");
    requireWholeProposal(proposal,select);
    if(draft.savedDigest!==null){
      const digest=await draft.folder.verifySavedVersion({purpose:"proposal"}).catch(()=>null);
      if(digest!==draft.savedDigest)throw stale();
    }
    editorDraft(proposal,project);
    const prepared=P().prepare(project,proposal,Waffle.validate);
    const count=prepared.apply((change,touched,scope)=>draft.host.edit(change,"Apply AI proposal",touched,scope));
    if(count)editorDrafts.delete(proposal);
    return count?proposal.ops.length:0;
  }
  function apply(ctx,proposal,select){
    if(proposal?.editor_source)return applyEditorProposal(proposal,ctx.project,select);
    if(v2(proposal))requireWholeProposal(proposal,select);
    // Validate on a copy first so a proposal can never leave an unopenable project.
    if(ctx.currentProject&&ctx.currentProject()!==ctx.project)throw Error("The open project changed. Review the proposal again.");
    return P().applyReviewed(ctx.project,proposal,{select,validate:Waffle.validate,currentProject:ctx.currentProject,
      edit:(...args)=>ctx.edit(...args),
      transform:(d,poses)=>WafflePCBEdit.placeAll(d,ctx.project,poses,ctx.defs)});
  }
  // One-click MCP setup: the configuration each MCP client expects, where it lives, and how
  // to add it. Waffle never edits another app's files: it copies the text and says where it goes.
  const quotePosix=a=>/^[\w@%+=:,./-]+$/.test(a)?a:"'"+String(a).replace(/'/g,"'\\''")+"'";
  const quoteWin=a=>/^[\w:./\\-]+$/.test(a)?a:'"'+String(a).replace(/(\\*)"/g,'$1$1\\"').replace(/(\\+)$/,'$1$1')+'"';
  const pythonFor=os=>os==="windows"?"python":"python3";
  const placeholderFor=os=>os==="windows"?"C:\\path\\to\\Design.waffle":"/absolute/path/to/Design.waffle";
  const fileUrlPath=url=>{let p=decodeURIComponent(new URL("../mcp/server.py",url).pathname);return /^\/[A-Za-z]:\//.test(p)?p.slice(1).replace(/\//g,"\\"):p;};
  const validProjectPath=p=>/^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/\0\r\n]+[\\/])[^\0\r\n]+$/.test(p);
  function platform(){const p=(globalThis.navigator?.platform||"")+" "+(globalThis.navigator?.userAgent||"");return /Mac/i.test(p)?"mac":/Win/i.test(p)?"windows":"linux";}
  const serverArgs=(script,path,access,workspaceRoot="")=>{
    const args=[script];
    if(path)args.push("--project",path);
    if(workspaceRoot)args.push("--workspace-root",workspaceRoot);
    if(access==="read")args.push("--read-only");
    else if(access==="write")args.push("--allow-write");
    else if(access==="full")args.push("--trust","full");
    return args;
  };
  const FOREIGN_PROJECT_RE=/\.(?:prjpcb|pcbdoc|schdoc|kicad_pro|kicad_pcb|kicad_sch|brd|sch|epro2?|epcb2?|esch2?|eprj[23]?|dsn)$/i;
  function verificationSummary(proposal,unit){
    const s=proposal?.summary;
    if(!s||typeof s!=="object"||!s.verification||typeof s.verification!=="object")return null;
    const v=s.verification, lines=[];
    if(s.block_name){
      const at=Array.isArray(s.placement?.at)&&s.placement.at.every(Number.isFinite)&&Waffle.units.sentence(Waffle.units.point(s.placement.at),unit);
      const rot=s.placement?.rotation!=null?s.placement.rotation+"°":"";
      const side=s.placement?.side||"Top";
      const maps=s.layers?.mapping?Object.entries(s.layers.mapping).filter(([a,b])=>a!==b).map(([a,b])=>a+" → "+b).join(", "):"";
      const room=s.room?.name?(s.room.locked?"Locked room: ":"Room: ")+s.room.name:"";
      lines.push([s.block_name,at&&"at "+at,rot,side,maps&&"layers "+maps,room].filter(Boolean).join(" · "));
    }
    for(const w of (v.stackup_warnings||[]).slice(0,4))lines.push("Stack-up: "+String(w));
    for(const imp of (v.impedance?.items||[]).filter(x=>!x.within_tolerance).slice(0,4)){
      const rec=imp.recommended_width_mm!=null?" (recommended "+Waffle.units.format(Number(imp.recommended_width_mm),unit)+")":"";
      lines.push("Impedance "+imp.net+": "+imp.actual_z_ohm+" Ω vs "+imp.target_ohm+" Ω ±"+imp.tolerance_pct+"%"+rec);
    }
    if(v.si?.checked&&(v.si.reference_voids||v.si.return_path_issues||v.si.diff_pair_issues)){
      lines.push("SI: "+(v.si.reference_voids||0)+" reference voids, "+(v.si.return_path_issues||0)+" return-path issues, "+(v.si.diff_pair_issues||0)+" diff-pair issues");
    }
    for(const cur of (v.current_capacity?.items||[]).slice(0,4)){
      lines.push("Current "+cur.net+": "+cur.current_a+" A exceeds "+cur.allowable_a+" A ("+cur.rise_c+" °C rise)");
    }
    if(v.drc?.checked){
      const waived=v.drc.block_waived?" ("+v.drc.block_waived+" waived)":"";
      lines.push("DRC: "+v.drc.block_violations+" active block violation"+(v.drc.block_violations===1?"":"s")+waived);
    }
    if(Array.isArray(s.adapted_traces)&&s.adapted_traces.length){
      lines.push("Adapted "+s.adapted_traces.length+" controlled-impedance trace"+(s.adapted_traces.length===1?"":"s")+" to target stack-up");
    }
    return {
      ok:!!v.ok,
      tone:v.ok?"success":"warning",
      headline:v.ok?"Verification passed (stack-up, impedance, SI, current, DRC)":"Verification flagged issues — review before applying",
      lines,
    };
  }
  function clients({serverPath,projectPath,workspaceRoot="",os=platform(),access="proposal"}){
    const win=os==="windows",cmd=pythonFor(os),quote=win?quoteWin:quotePosix;
    const project=projectPath||(workspaceRoot?"":placeholderFor(os));
    const args=serverArgs(serverPath,project,access,workspaceRoot);
    const entry={command:cmd,args},json=o=>JSON.stringify(o,null,2),mcp={mcpServers:{"waffle-eda":entry}};
    const desktop={mac:"~/Library/Application Support/Claude/claude_desktop_config.json",windows:"%APPDATA%\\Claude\\claude_desktop_config.json",linux:"~/.config/Claude/claude_desktop_config.json"}[os];
    const cursorGlobal=win?"%USERPROFILE%\\.cursor\\mcp.json":"~/.cursor/mcp.json";
    const cursorFile=cursorGlobal+(win?" (all projects) or .cursor\\mcp.json in the project folder":" (all projects) or .cursor/mcp.json in the project folder");
    const codexFile=win?"%USERPROFILE%\\.codex\\config.toml":"~/.codex/config.toml";
    const folder=projectPath?projectPath.replace(/[\\/][^\\/]*$/,"").replace(/^([A-Za-z]:)$/,"$1\\")||"/":"<project folder>";
    return [
      {id:"claude-desktop",name:"Claude Desktop",file:desktop,text:json(mcp),
        steps:["In Claude Desktop open Settings › Developer › Edit Config (it opens "+desktop+").","Add the \"waffle-eda\" entry under \"mcpServers\", keeping any servers already there, and save.","Quit and reopen Claude Desktop."],
        note:os==="linux"?"Claude Desktop has no official Linux build; this path is used by community builds.":""},
      {id:"claude-code",name:"Claude Code",file:"Terminal (or .mcp.json in "+folder+")",text:"claude mcp add waffle-eda -- "+[cmd,...args].map(quote).join(" "),
        steps:["Run this command in a terminal. It adds Waffle EDA for you in the current folder.","To share it with everyone working on the project, add --scope project: Claude Code then writes .mcp.json in that folder.","Check with: claude mcp list"],
        alternate:{label:".mcp.json",text:json(mcp)}},
      {id:"cursor",name:"Cursor",file:cursorFile,text:json(mcp),
        steps:["Open Cursor Settings › MCP › Add new global MCP server (it opens "+cursorGlobal+").","Add the \"waffle-eda\" entry under \"mcpServers\" and save. Cursor reloads it."]},
      {id:"vscode",name:"VS Code",file:".vscode/mcp.json in the workspace folder",text:json({servers:{"waffle-eda":{type:"stdio",...entry}}}),
        steps:["Create or open .vscode/mcp.json in the workspace (or run MCP: Add Server… from the Command Palette).","Add the \"waffle-eda\" entry under \"servers\" and save, then start it from the file's Start button.","Use it from Copilot Chat in Agent mode."]},
      {id:"codex",name:"OpenAI Codex",file:codexFile,text:"[mcp_servers.waffle-eda]\ncommand = "+JSON.stringify(cmd)+"\nargs = ["+args.map(a=>JSON.stringify(a)).join(", ")+"]\n",
        steps:["Add this table to "+codexFile+" (the Codex CLI and IDE extension share it), or run: codex mcp add waffle-eda -- "+[cmd,...args].map(quote).join(" "),"Restart Codex."],
        note:"Check the Codex docs if your version reads MCP servers from somewhere else; the format has changed between releases."},
      {id:"chatgpt",name:"ChatGPT desktop",file:"Not a local file",text:[cmd,...args].map(quote).join(" "),
        steps:["ChatGPT adds MCP servers as connectors in developer mode (Settings › Connectors), and those are remote servers reached over HTTPS.","Waffle's server runs locally over stdio, so ChatGPT cannot start it directly. Use Codex (above), or put the server behind an MCP stdio-to-HTTP bridge you trust."],
        note:"Uncertain: OpenAI's support for local MCP servers in the ChatGPT apps is changing; check the current ChatGPT help pages."}
    ];
  }
  function open(ctx){
    const K=globalThis.WaffleUIKit,mk=(tag,t,cl)=>WaffleNavCommon.el(tag, t, cl);
    const button=(text,run,variant="secondary",size)=>K.button(text,{variant,size,run});
    const os=platform(),cmd=pythonFor(os),placeholder=placeholderFor(os);
    let pythonScript=os==="windows"?"C:\\path\\to\\Waffle\\mcp\\server.py":"/absolute/path/to/Waffle/mcp/server.py";
    if(globalThis.location?.protocol==="file:"){try{pythonScript=fileUrlPath(location.href);}catch{}}
    pythonScript=globalThis.WaffleHost?.mcpServerPath||pythonScript;
    const access=K.select([["read","Read only"],["proposal","Propose changes for review"],["write","Allow writes to this saved project"],["full","Full trust (writes + harness workspace roots)"]],{label:"Saved project access"});
    const wsInput=K.field({placeholder:"Optional",label:"Workspace root folder"});
    wsInput.spellcheck=false;wsInput.autocomplete="off";
    const configuration=(path,ws)=>JSON.stringify({mcpServers:{"waffle-eda":{command:cmd,args:serverArgs(pythonScript,path||(ws?"":placeholder),access.value,ws)}}},null,2);
    const input=K.field({placeholder:os==="windows"?"C:\\path\\to\\Design.waffle (or .PrjPcb / .kicad_pro)":"/path/to/Design.waffle (or .PrjPcb / .kicad_pro)",label:"Saved project"});
    input.spellcheck=false;input.autocomplete="off";input.setAttribute("data-project-path","");
    const output=K.codeBlock(""),copy=button("Copy configuration",null,"quiet","sm"),status=K.statusLine("");
    output.setAttribute("data-config-preview","");copy.setAttribute("data-copy-config","");status.setAttribute("data-copy-status","");
    const say=(line,text)=>{line.querySelector(".ui-status-text").textContent=text;};
    // The two disclosures sit where they were: the raw configuration after Server access (closed), the setup steps
    // after the client select (open). Their copy buttons act on the whole section, so they sit on its heading row.
    const serverAccess=K.section("Server access",{},
      K.propRow("Access",access,{help:"Choose whether clients can read, propose edits, write in place, or use full workspace trust."}),
      K.propRow("Saved project",input,{help:"Absolute path to a .waffle project or foreign Altium/KiCad design (optional if workspace root is set)."}),
      K.propRow("Workspace root",wsInput,{help:"Optional folder granted for multi-project switching and eval-kit block extraction."}));
    const rawConfig=K.section("Client configuration",{collapsible:true,open:false,actions:[copy]},output,status);

    function update(){
      const path=input.value.trim(), ws=wsInput.value.trim();
      const okPath=!path||validProjectPath(path), okWs=!ws||validProjectPath(ws);
      const foreignWrite=Boolean(path&&FOREIGN_PROJECT_RE.test(path)&&(access.value==="write"||access.value==="full"));
      const hasTarget=Boolean(path||ws||access.value==="full");
      output.textContent=configuration(path,ws);
      copy.disabled=!(okPath&&okWs&&hasTarget&&!foreignWrite);
      say(status,(path&&!okPath)?"Enter an absolute path to a .waffle project folder/manifest or foreign Altium/KiCad/Eagle/EasyEDA/OrCAD design."
        :(ws&&!okWs)?"Enter an absolute workspace directory path."
        :foreignWrite?"Foreign designs open read-only: choose Read only / Propose, or leave Saved project blank and pass a Workspace root."
        :(!hasTarget)?"Enter a project path, workspace root, or select Full trust.":"");
    }
    const pick=K.select([],{label:"MCP client"});
    const where=mk("p"),steps=mk("ol",null,"ai-steps"),pre=K.codeBlock(""),note=mk("p"),said=K.statusLine("");
    let list=[],alt=false;
    const copyText=async text=>{try{if(!navigator.clipboard?.writeText)throw Error();await navigator.clipboard.writeText(text);return true;}catch{const t=mk("textarea");t.value=text;document.body.append(t);t.select();let ok=false;try{ok=document.execCommand?.("copy")===true;}catch{}t.remove();return ok;}};
    const copyBtn=button("Copy",async()=>{say(said,await copyText(pre.textContent)?"Copied. Paste it where shown above.":"Select the text and copy it.");},"quiet","sm");
    const altBtn=button("",()=>{alt=!alt;show();},"quiet","sm");
    const setup=K.section("Setup instructions",{collapsible:true,actions:[altBtn,copyBtn]},where,steps,pre,said,note);
    function show(){
      const c=list.find(x=>x.id===pick.value)||list[0];if(!c)return;
      where.textContent="Goes in: "+(alt&&c.alternate?c.alternate.label+" in the project folder":c.file);
      steps.replaceChildren(...c.steps.map(t=>mk("li",t)));pre.textContent=alt&&c.alternate?c.alternate.text:c.text;
      note.textContent=c.note||"Waffle does not edit other apps' settings: copy this and add it yourself.";
      altBtn.hidden=!c.alternate;altBtn.textContent=alt?"Show command":"Show "+(c.alternate?.label||"");say(said,"");
    }
    pick.onchange=()=>{alt=false;show();};
    function refreshClients(){
      const keep=pick.value, p=input.value.trim(), ws=wsInput.value.trim();
      list=clients({serverPath:pythonScript,access:access.value,projectPath:validProjectPath(p)?p:"",workspaceRoot:validProjectPath(ws)?ws:""});
      if(!pick.options.length)for(const c of list)pick.add(new Option(c.name,c.id));pick.value=keep||list[0].id;show();
    }
    input.addEventListener("input",refreshClients);
    wsInput.addEventListener("input",()=>{update();refreshClients();});
    access.onchange=()=>{update();refreshClients();};
    input.oninput=update;update();refreshClients();
    copy.onclick=async()=>{
      if(copy.disabled)return;
      try{if(!globalThis.navigator?.clipboard?.writeText)throw Error();await navigator.clipboard.writeText(output.textContent);say(status,"Copied");}
      catch{
        const selection=window.getSelection?.();if(selection && document.createRange){const range=document.createRange();range.selectNodeContents(output);selection.removeAllRanges();selection.addRange(range);}
        let copied=false;try{copied=document.execCommand?.("copy")===true;}catch{}
        say(status,copied?"Copied":"Select the configuration and use Copy.");
      }
    };
    const fail=e=>{d.update({status:K.statusLine(e.message,{tone:"danger"})});};
    // Review proposal… turns the dialog into the review of the chosen proposal, in the same frame.
    const review=async()=>{try{
      const f=await ctx.pickFile([".waffle-ai"]);if(!f)return false;const proposal=globalThis.Waffle.readJSON(await f.text(),"AI proposal file");
      if(ctx.currentProject&&ctx.currentProject()!==ctx.project)throw Error("The open project changed. Open the proposal again.");
      await prepareFolderProposal(ctx,proposal);
      if(!d.open)return false;
      const second=v2(proposal),wholeOnly=second&&P().isWholeOnly(proposal),size=100,first=second?P().inspect(proposal,ctx.project,size):inspect(proposal,ctx.project);
      const total=second?proposal.ops.length:first.length,excluded=new Set();let offset=0;
      const body=[];
      // A proposal that releases a revision seals Undo when it applies: said before Apply.
      const sealing=second?P().releasesAdded(ctx.project,proposal):[];
      if(sealing.length)body.push(K.notice({tone:"warning",text:(await globalThis.WaffleLazy.need("WaffleRevisionsUI")).sealWarning(sealing)}));
      const ver=second?verificationSummary(proposal,ctx.project?.units):null;
      if(ver){
        const notice=K.notice({tone:ver.tone,title:ver.headline,live:true});
        const box=notice.querySelector(".ui-notice-text")||notice;
        for(const text of ver.lines)box.append(mk("p",text,"ui-settings-note"));
        body.push(notice);
      } else if(second&&proposal.summary)body.push(mk("p",typeof proposal.summary==="string"?proposal.summary:proposal.tool||"Proposed edits","side-note"));
      const list=mk("div"),status=mk("p",null,"side-note");status.setAttribute("role","status");
      const previous=button("Previous changes",()=>page(offset-size)),next=button("Next changes",()=>page(offset+size));
      body.push(list,status);
      if(total>size)body.push(previous,next);
      const applyAction={label:wholeOnly?"Apply all":"Apply selected",role:"primary",default:false,run:async()=>{try{
        const selected=second?(wholeOnly?proposal.ops.map((_,i)=>i):proposal.ops.map((_,i)=>i).filter(i=>!excluded.has(i))):first.filter((_,i)=>!excluded.has(i)).map(x=>x.row);
        if(!selected.length)return false;
        applyAction.button.disabled=true;
        if(ctx.folderProject||proposal.format2_base)await prepareFolderProposal(ctx,proposal);
        const count=await (second?apply(ctx,proposal,selected):apply(ctx,{...proposal,changes:selected}));
        if(!count){fail(Error("The edit was blocked. Check the document's edit lock and revision, then try again."));return false;}
        ctx.info(WaffleI18n.plural(count, "proposed edit")+" applied");
      }catch(e){fail(e);return false;}finally{if(d.open)summary();}}};
      function page(start){
        try{
          const rows=!start?first:second?P().inspect(proposal,ctx.project,size,start):first.slice(start,start+size);
          offset=start;list.replaceChildren();previous.disabled=!offset;next.disabled=offset+size>=total;
          rows.forEach((r,n)=>{
            const index=start+n,l=mk("label",null,"work-row"),cb=mk("input",null,"ui-checkbox");cb.type="checkbox";cb.checked=wholeOnly||!excluded.has(index);cb.disabled=wholeOnly;
            cb.onchange=()=>{if(wholeOnly)return;if(cb.checked)excluded.delete(index);else excluded.add(index);summary();};
            const line=mk("span",second?r.label:r.i.ref+" · "+r.row.field);
            line.append(mk("small",second?r.detail:r.d.name+"   "+r.row.before+" → "+r.row.after));l.append(cb,line);list.append(l);
          });
          summary();
        }catch(e){fail(e);applyAction.button.disabled=true;}
      }
      function summary(){status.textContent=(offset+1)+"–"+Math.min(offset+size,total)+" of "+WaffleI18n.plural(total, "change")+(wholeOnly?" · applied as one change":" · "+(total-excluded.size)+" selected");applyAction.button.disabled=!wholeOnly&&excluded.size===total;}
      d.update({title:"Review proposed edits",body,status:"",actions:[{label:"Close",role:"dismiss"},applyAction]});page(0);
      (list.querySelector("input:not(:disabled)")||d.querySelector(".ui-split-foot-end button")).focus({preventScroll:true});
    }catch(e){fail(e);}return false;};
    // Enter in a field changes nothing, as before the builder: the primary only closes the dialog.
    const d=WaffleShell.dialog({title:"AI integration",frame:"banded",labelWidth:120,initialFocus:access,
      body:[mk("p","Connect an MCP client to a saved project to inspect components and nets, check connectivity, or explain Altium rules. Review proposed edits here."),
        serverAccess,rawConfig,K.section("Set up an AI client",{},K.propRow("MCP client",pick,{help:"Generates the configuration snippet for your client."})),setup,
        mk("p","To chat with Claude, ChatGPT or a local model inside Waffle, open Tools › AI assistant.")],
      actions:[{label:"Review proposal…",role:"utility",run:review},{label:"Close",role:"primary",default:false}]});
  }
  return {open,inspect,apply,clients,verificationSummary,prepareFolderProposal,bindEditorProposal};
})();
