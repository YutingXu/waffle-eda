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
  function bindEditorProposal(proposal,{host,project,revision,documentId,folder,current,savedDigest}){
    if(!current?.()||host.revision()!==revision||proposal.ops.some(op=>op.document!==documentId))throw stale();
    P().inspect(proposal,project,0);
    proposal.editor_source={projectId:project.id,documentId,revision};
    proposal.source_sha256=savedDigest??null;
    freeze(proposal);
    editorDrafts.set(proposal,{host,project,folder,current,savedDigest,reviewed:false});
  }
  function inspect(proposal,p){
    if(!proposal?.editor_source)return v2(proposal)?P().inspect(proposal,p):P().inspectV1(proposal,p);
    const draft=editorDraft(proposal,p), rows=P().inspect(proposal,p);
    draft.reviewed=true;
    return rows;
  }
  async function prepareFolderProposal(ctx,proposal){
    const session=ctx.folderProject,base=proposal.format2_base;
    if(!session&&!base)return;
    if(!session||!base||base.project_id!==ctx.project.id)throw Error("Open the saved project folder used to draft this proposal.");
    const version=await session.verifySavedVersion({purpose:"proposal"});
    if(version!==proposal.source_sha256)throw Error("The saved project changed. Generate a fresh proposal.");
    await session.requireClosure({purpose:"proposal",assets:false});
    if(ctx.currentProject&&ctx.currentProject()!==ctx.project)throw Error("The open project changed. Review the proposal again.");
  }
  function requireWholeProposal(proposal,select){
    if(select===undefined)return;
    const selected=new Set(select);
    if(proposal.ops.some((_,index)=>!selected.has(index)))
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
    const count=prepared.apply((change,touched,scope)=>draft.host.edit(change,"Apply AI Proposal",touched,scope));
    if(count)editorDrafts.delete(proposal);
    return count?proposal.ops.length:0;
  }
  function apply(ctx,proposal,select){
    if(proposal?.editor_source)return applyEditorProposal(proposal,ctx.project,select);
    if(v2(proposal)&&proposal.summary?.command==="butter.ai.draft"&&proposal.ops?.some(op=>op.path?.[0]==="points"))
      requireWholeProposal(proposal,select);
    // Validate on a copy first so a proposal can never leave an unopenable project.
    if(ctx.currentProject&&ctx.currentProject()!==ctx.project)throw Error("The open project changed. Review the proposal again.");
    return P().applyChecked(ctx.project,proposal,{select,validate:Waffle.validate,edit:(fn,label,touched,scope)=>ctx.edit(fn,label,touched,scope),
      transform:(d,i,props)=>{
        const WE=globalThis.WaffleWireEdit,beforePolys=WE?.wireSnapshot?.(d,ctx.defs,[i])||[];
        const moved=Waffle.transformPart(d,i,ctx.defs.get(i.def),props,undefined,{defs:ctx.defs});
        return WE?.finish?[...moved,...WE.finish(d,ctx.defs,moved,{beforePolys})]:moved;
      }});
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
  const FOREIGN_PROJECT_RE=/\.(?:prjpcb|pcbdoc|schdoc|kicad_pro|kicad_pcb|kicad_sch|brd|sch|epro|epcb|esch|eprj)$/i;
  function verificationSummary(proposal){
    const s=proposal?.summary;
    if(!s||typeof s!=="object"||!s.verification||typeof s.verification!=="object")return null;
    const v=s.verification, lines=[];
    if(s.block_name){
      const at=Array.isArray(s.placement?.at)?s.placement.at.join(", "):"";
      const rot=s.placement?.rotation!=null?s.placement.rotation+"°":"";
      const side=s.placement?.side||"Top";
      const maps=s.layers?.mapping?Object.entries(s.layers.mapping).filter(([a,b])=>a!==b).map(([a,b])=>a+" → "+b).join(", "):"";
      const room=s.room?.name?(s.room.locked?"Locked room: ":"Room: ")+s.room.name:"";
      lines.push([s.block_name,at&&"at ("+at+") mm",rot,side,maps&&"layers "+maps,room].filter(Boolean).join(" · "));
    }
    for(const w of (v.stackup_warnings||[]).slice(0,4))lines.push("Stack-up: "+String(w));
    for(const imp of (v.impedance?.items||[]).filter(x=>!x.within_tolerance).slice(0,4)){
      const rec=imp.recommended_width_mm!=null?" (recommended "+imp.recommended_width_mm+" mm)":"";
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
    const mk=(tag,t,cl)=>WaffleNavCommon.el(tag, t, cl);
    const dlg=mk("dialog",null,"work-dialog ui-dialog ai-integration-dialog"),title=mk("h2","AI integration"),content=mk("div"),body=mk("div",null,"ai-settings-body"),msg=mk("p",null,"ui-status-line"),footer=mk("div",null,"work-actions");
    const button=(text,run,variant="secondary",size)=>{
      if(globalThis.WaffleUI?.nativeButton)return WaffleUI.nativeButton(text,run,null,null,{variant,size});
      const b=mk("button",text,"ui-button");b.type="button";b.dataset.variant=variant;if(size)b.dataset.size=size;b.onclick=run;return b;
    };
    const settingRow=(label,help,control,id)=>{
      const row=mk("div",null,"ui-settings-row"),lbl=mk(id?"label":"span",label,"ui-settings-label"),slot=mk("div",null,"ui-settings-control");
      if(id)lbl.setAttribute("for",id);
      row.append(lbl);
      if(help)row.append(mk("span",help,"ui-settings-help"));
      slot.append(control);row.append(slot);
      return row;
    };
    const close=button("Close",()=>dlg.close());msg.setAttribute("role","alert");content.append(body,msg);dlg.append(title,content,footer);
    dlg.onclose=()=>dlg.remove();
    body.append(mk("p","Connect an MCP client to a saved project to inspect components and nets, check connectivity, or explain Altium rules. Review proposed edits here.","ui-settings-note"));
    const os=platform(),cmd=pythonFor(os),placeholder=placeholderFor(os);
    let pythonScript=os==="windows"?"C:\\path\\to\\Waffle\\mcp\\server.py":"/absolute/path/to/Waffle/mcp/server.py";
    if(globalThis.location?.protocol==="file:"){try{pythonScript=fileUrlPath(location.href);}catch{}}
    pythonScript=globalThis.WaffleHost?.mcpServerPath||pythonScript;
    const access=mk("select",null,"ui-field");access.id="ai-saved-access";access.setAttribute("aria-label","Saved project access");
    for(const [v,t] of [["read","Read only"],["proposal","Propose changes for review"],["write","Allow writes to this saved project"],["full","Full trust (writes + harness workspace roots)"]])access.add(new Option(t,v));
    const wsInput=mk("input",null,"ui-field");
    wsInput.id="ai-workspace-root";wsInput.type="text";wsInput.value="";wsInput.placeholder=os==="windows"?"C:\\path\\to\\designs (optional workspace root)":"/path/to/designs (optional workspace root)";
    wsInput.spellcheck=false;wsInput.autocomplete="off";wsInput.setAttribute("aria-label","Workspace root folder");
    const configuration=(path,ws)=>JSON.stringify({mcpServers:{"waffle-eda":{command:cmd,args:serverArgs(pythonScript,path||(ws?"":placeholder),access.value,ws)}}},null,2);
    const input=mk("input",null,"ui-field"), output=mk("pre",null,"ai-code-block"), copy=button("Copy configuration",null,"secondary","sm"), status=mk("span",null,"ui-status-line");
    input.id="ai-saved-project";input.type="text";input.value=globalThis.WaffleHost?.projectPath||"";input.placeholder=os==="windows"?"C:\\path\\to\\Design.waffle (or .PrjPcb / .kicad_pro)":"/path/to/Design.waffle (or .PrjPcb / .kicad_pro)";
    input.spellcheck=false;input.autocomplete="off";input.setAttribute("data-project-path","");input.setAttribute("aria-label","Saved project");
    output.setAttribute("data-config-preview","");copy.setAttribute("data-copy-config","");
    status.setAttribute("data-copy-status","");status.setAttribute("role","status");

    const accessGroup=mk("section",null,"ui-settings-group");
    accessGroup.append(
      mk("h3","Server access","ui-settings-group-title"),
      settingRow("Saved project access","Choose whether clients can read, propose edits, write in place, or use full workspace trust.",access,access.id),
      settingRow("Saved project","Absolute path to a .waffle project or foreign Altium/KiCad design (optional if workspace root is set).",input,input.id),
      settingRow("Workspace root","Optional folder granted for multi-project switching and eval-kit block extraction.",wsInput,wsInput.id)
    );
    const details=mk("details",null,"connection-card ai-raw-config");
    const rawActions=mk("div",null,"ai-code-actions");rawActions.append(status,copy);
    details.append(mk("summary","Client configuration"),output,rawActions);
    accessGroup.append(details);

    function update(){
      const path=input.value.trim(), ws=wsInput.value.trim();
      const okPath=!path||validProjectPath(path), okWs=!ws||validProjectPath(ws);
      const foreignWrite=Boolean(path&&FOREIGN_PROJECT_RE.test(path)&&(access.value==="write"||access.value==="full"));
      const hasTarget=Boolean(path||ws||access.value==="full");
      output.textContent=configuration(path,ws);
      copy.disabled=!(okPath&&okWs&&hasTarget&&!foreignWrite);
      status.textContent=(path&&!okPath)?"Enter an absolute path to a .waffle project folder/manifest or foreign Altium/KiCad/Eagle/EasyEDA design."
        :(ws&&!okWs)?"Enter an absolute workspace directory path."
        :foreignWrite?"Foreign designs open read-only: choose Read only / Propose, or leave Saved project blank and pass a Workspace root."
        :(!hasTarget)?"Enter a project path, workspace root, or select Full trust.":"";
    }
    const clientGroup=mk("section",null,"ui-settings-group");
    const pick=mk("select",null,"ui-field");pick.id="ai-mcp-client";pick.setAttribute("aria-label","MCP client");
    const setup=mk("details",null,"connection-card mcp-setup ai-setup"),where=mk("p",null,"ui-settings-note"),steps=mk("ol",null,"ai-steps"),pre=mk("pre",null,"ai-code-block"),note=mk("p",null,"ui-settings-note"),row=mk("div",null,"ai-code-actions"),said=mk("span",null,"ui-status-line");
    setup.open=true;
    let list=[],alt=false;
    const copyText=async text=>{try{if(!navigator.clipboard?.writeText)throw Error();await navigator.clipboard.writeText(text);return true;}catch{const t=mk("textarea");t.value=text;document.body.append(t);t.select();let ok=false;try{ok=document.execCommand?.("copy")===true;}catch{}t.remove();return ok;}};
    const copyBtn=button("Copy",async()=>{said.textContent=await copyText(pre.textContent)?"Copied. Paste it where shown above.":"Select the text and copy it.";},"secondary","sm");
    const altBtn=button("",()=>{alt=!alt;show();},"quiet","sm");
    row.append(said,altBtn,copyBtn);
    setup.append(mk("summary","Setup instructions"),where,steps,pre,row,note);
    clientGroup.append(
      mk("h3","Set up an AI client","ui-settings-group-title"),
      settingRow("MCP client","Generates the configuration snippet for your client.",pick,pick.id),
      setup
    );
    function show(){
      const c=list.find(x=>x.id===pick.value)||list[0];if(!c)return;
      where.textContent="Goes in: "+(alt&&c.alternate?c.alternate.label+" in the project folder":c.file);
      steps.replaceChildren(...c.steps.map(t=>mk("li",t)));pre.textContent=alt&&c.alternate?c.alternate.text:c.text;
      note.textContent=c.note||"Waffle does not edit other apps' settings: copy this and add it yourself.";
      altBtn.hidden=!c.alternate;altBtn.textContent=alt?"Show command":"Show "+(c.alternate?.label||"");said.textContent="";
    }
    pick.onchange=()=>{alt=false;show();};
    function refreshClients(){
      const keep=pick.value, p=input.value.trim(), ws=wsInput.value.trim();
      list=clients({serverPath:pythonScript,access:access.value,projectPath:validProjectPath(p)?p:"",workspaceRoot:validProjectPath(ws)?ws:""});
      if(!pick.options.length)for(const c of list)pick.add(new Option(c.name,c.id));pick.value=keep||list[0].id;show();
    }
    body.append(accessGroup,clientGroup,mk("p","To chat with Claude, ChatGPT or a local model inside Waffle, open Tools › AI Assistant.","ui-settings-note ai-assistant-note"));
    input.addEventListener("input",refreshClients);
    wsInput.addEventListener("input",()=>{update();refreshClients();});
    access.onchange=()=>{update();refreshClients();};
    input.oninput=update;update();refreshClients();
    copy.onclick=async()=>{
      if(copy.disabled)return;
      try{if(!globalThis.navigator?.clipboard?.writeText)throw Error();await navigator.clipboard.writeText(output.textContent);status.textContent="Copied";}
      catch{
        const selection=window.getSelection?.();if(selection && document.createRange){const range=document.createRange();range.selectNodeContents(output);selection.removeAllRanges();selection.addRange(range);}
        let copied=false;try{copied=document.execCommand?.("copy")===true;}catch{}
        status.textContent=copied?"Copied":"Select the configuration and use Copy.";
      }
    };
    const review=button("Review proposal…",async()=>{try{
      const f=await ctx.pickFile([".waffle-ai"]);if(!f)return;const proposal=JSON.parse(await f.text());
      if(ctx.currentProject&&ctx.currentProject()!==ctx.project)throw Error("The open project changed. Open the proposal again.");
      await prepareFolderProposal(ctx,proposal);
      if(!dlg.open)return;
      const second=v2(proposal),size=100,first=second?P().inspect(proposal,ctx.project,size):inspect(proposal,ctx.project);
      const total=second?proposal.ops.length:first.length,excluded=new Set();let offset=0;
      body.replaceChildren();title.textContent="Review proposed edits";msg.textContent="";
      const ver=second?verificationSummary(proposal):null;
      if(ver){
        let notice;
        if(globalThis.WaffleUIKit?.notice){
          notice=WaffleUIKit.notice({tone:ver.tone,title:ver.headline,live:true});
          const box=notice.querySelector(".ui-notice-text")||notice;
          for(const text of ver.lines)box.append(mk("p",text,"ui-settings-note"));
        } else {
          notice=mk("div",null,"ui-notice");notice.dataset.tone=ver.tone;
          const dot=mk("span",null,"ui-dot");dot.dataset.tone=ver.tone;
          const box=mk("div",null,"ui-notice-text");
          box.append(mk("span",ver.headline,"ui-notice-title"));
          for(const text of ver.lines)box.append(mk("p",text,"ui-settings-note"));
          notice.append(dot,box);
        }
        body.append(notice);
      } else if(second&&proposal.summary)body.append(mk("p",typeof proposal.summary==="string"?proposal.summary:proposal.tool||"Proposed edits","side-note"));
      const list=mk("div"),status=mk("p",null,"side-note");status.setAttribute("role","status");
      const previous=button("Previous changes",()=>page(offset-size)),next=button("Next changes",()=>page(offset+size));
      body.append(list,status);
      if(total>size)body.append(previous,next);
      const applyButton=button("Apply selected",async()=>{try{
        const selected=second?proposal.ops.map((_,i)=>i).filter(i=>!excluded.has(i)):first.filter((_,i)=>!excluded.has(i)).map(x=>x.row);
        if(!selected.length)return;
        applyButton.disabled=true;
        if(ctx.folderProject||proposal.format2_base)await prepareFolderProposal(ctx,proposal);
        const count=await (second?apply(ctx,proposal,selected):apply(ctx,{...proposal,changes:selected}));
        if(!count){msg.textContent="The edit was blocked. Check the document's edit lock and revision, then try again.";return;}
        dlg.close();ctx.info(count+" proposed edits applied");
      }catch(e){msg.textContent=e.message;}finally{if(dlg.open)summary();}},"primary");
      applyButton.dataset.uiDefault="false";
      function page(start){
        try{
          const rows=!start?first:second?P().inspect(proposal,ctx.project,size,start):first.slice(start,start+size);
          offset=start;list.replaceChildren();previous.disabled=!offset;next.disabled=offset+size>=total;
          rows.forEach((r,n)=>{
            const index=start+n,l=mk("label",null,"work-row"),cb=mk("input",null,"ui-checkbox");cb.type="checkbox";cb.checked=!excluded.has(index);
            cb.onchange=()=>{if(cb.checked)excluded.delete(index);else excluded.add(index);summary();};
            const line=mk("span",second?r.label:r.i.ref+" · "+r.row.field);
            line.append(mk("small",second?r.detail:r.d.name+"   "+r.row.before+" → "+r.row.after));l.append(cb,line);list.append(l);
          });
          summary();
        }catch(e){msg.textContent=e.message;applyButton.disabled=true;}
      }
      function summary(){status.textContent=(offset+1)+"–"+Math.min(offset+size,total)+" of "+total+" changes · "+(total-excluded.size)+" selected";applyButton.disabled=excluded.size===total;}
      footer.replaceChildren(close,applyButton);page(0);
      WaffleShell.adoptDialog(dlg,{actions:footer});
      (list.querySelector("input")||close).focus({preventScroll:true});
    }catch(e){msg.textContent=e.message;}},"primary");
    review.dataset.uiDefault="false";
    footer.append(close,review);
    WaffleShell.adoptDialog(dlg,{title,body:content,actions:footer,initialFocus:access});
    document.body.append(dlg);dlg.showModal();
  }
  return {open,inspect,apply,clients,verificationSummary,prepareFolderProposal,bindEditorProposal};
})();
