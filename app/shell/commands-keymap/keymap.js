"use strict";

// Resolve keys through a trie of key indices and modifier masks, without allocating
// on keydown. Presets and user overrides replace defaults by command.
if(!globalThis.WaffleShared&&typeof require==="function")require("../prefs-theme-i18n/theme.js");
globalThis.WaffleKeymap = (() => {
  const CTRL=1,SHIFT=2,ALT=4,META=8,MODS=CTRL|ALT|META,MODIFIER=-2;
  const platform=globalThis.navigator?.platform||"";
  let mac=/Mac|iPhone|iPad/i.test(platform),linux=!mac&&/Linux/i.test(platform);
  const pcMeta=/^Win/i.test(platform)?"Win":/Linux/i.test(platform)?"Super":"Meta";
  const markPlatform=()=>globalThis.document?.documentElement?.toggleAttribute?.("data-mac-shortcuts",mac);
  markPlatform();

  // ---------------------------------------------------------------- keys
  const names=[],byName=new Map(),fromKey=new Map(),fromCode=new Map(),shifted=[];
  function key(name,keys=[name],codes=[],implied=false){
    const i=names.length;names.push(name);shifted.push(implied);byName.set(name.toLowerCase(),i);
    for(const k of keys)fromKey.set(k,i);for(const c of codes)fromCode.set(c,i);return i;
  }
  for(let c=65;c<91;c++){const L=String.fromCharCode(c);key(L,[L,L.toLowerCase()],["Key"+L]);}
  for(let d=0;d<10;d++)key(String(d),[String(d)],["Digit"+d,"Numpad"+d]);
  for(let f=1;f<=24;f++)key("F"+f,["F"+f],["F"+f]);
  const SPACE=key("Space",[" ","Spacebar"],["Space"]),ESCAPE=key("Escape",["Escape","Esc"],["Escape"]);
  key("Enter",["Enter"],["Enter","NumpadEnter"]);key("Tab",["Tab"],["Tab"]);key("Backspace",["Backspace"],["Backspace"]);
  key("Delete",["Delete","Del"],["Delete"]);key("Insert",["Insert"],["Insert"]);key("Home",["Home"],["Home"]);key("End",["End"],["End"]);
  key("PageUp",["PageUp"],["PageUp"]);key("PageDown",["PageDown"],["PageDown"]);
  for(const d of ["Up","Down","Left","Right"])key(d,["Arrow"+d,d],["Arrow"+d]);
  key("ContextMenu",["ContextMenu"],["ContextMenu"]);
  for(const [k,codes] of [["-",["Minus","NumpadSubtract"]],["=",["Equal"]],["\\",["Backslash","IntlBackslash"]],["/",["Slash","NumpadDivide"]],
    [",",["Comma"]],[".",["Period"]],[";",["Semicolon"]],["'",["Quote"]],["[",["BracketLeft"]],["]",["BracketRight"]],["`",["Backquote"]]])key(k,[k],codes);
  // Characters typed with Shift on common layouts: the character carries the Shift.
  key("+",["+"],["NumpadAdd"],true);key("*",["*"],["NumpadMultiply"],true);
  for(const k of "?!@#$%^&()_{}|:\"<>~")key(k,[k],[],true);
  for(const m of ["Shift","Control","Meta","Alt","AltGraph","CapsLock","OS","Fn","FnLock","Hyper","Super","NumLock","ScrollLock","Symbol","SymbolLock"])fromKey.set(m,MODIFIER);
  const aliases={esc:"escape",del:"delete",return:"enter",spacebar:"space",pgup:"pageup",pgdn:"pagedown",arrowup:"up",arrowdown:"down",
    arrowleft:"left",arrowright:"right","↑":"up","↓":"down","←":"left","→":"right",plus:"+",minus:"-",backslash:"\\",slash:"/",equal:"=",comma:",",period:".",question:"?"};
  const ENTER=byName.get("enter");
  // The key index of an event, or MODIFIER, or -1. Alt changes e.key on macOS (Alt+F
  // types "ƒ"), so Alt chords and unmapped layouts resolve by physical key.
  function eventKey(e){
    let i;
    // Ctrl/⌘ digits resolve by physical key too: Mod+Shift+1 types "!" on a US layout (selection memory).
    if(!e.altKey&&!((e.ctrlKey||e.metaKey)&&e.code&&e.code.length===6&&e.code.startsWith("Digit"))){i=fromKey.get(e.key);if(i!==undefined)return i;}
    i=fromCode.get(e.code);if(i!==undefined)return i;
    i=fromKey.get(e.key);return i===undefined?-1:i;
  }
  function eventMask(e,i){
    const m=(e.ctrlKey?CTRL:0)|(e.shiftKey?SHIFT:0)|(e.altKey?ALT:0)|(e.metaKey?META:0);
    return i>=0&&shifted[i]?m&~SHIFT:m;
  }
  const held=e=>!e.altKey&&(e.ctrlKey||e.metaKey);
  // The symbols of a US keyboard, each after what its key types without Shift.
  const US="1!2@3#4$5%6^7&8*9(0)-_=+[{]}\\|;:'\"`~,<.>/?";
  const printed=e=>{const key=names[fromCode.get(e.code)];return e.key===key||US.indexOf(key+e.key)%2===0;};
  // The chord by what the layout types, or -1 where that is no other: / is Shift+7 on a German keyboard, 3 is Shift+3
  // on a French one, and Ctrl+Alt+Z is pressed on the key a US keyboard calls Y. Option on a Mac types symbols: [ is
  // Option+5 on a German one. (With ⌘ held some engines leave Shift out of e.key: a character on its US key is then no
  // other chord.)
  function typedChord(e){
    const i=fromKey.get(e.key),letter=/^[a-z]$/i.test(e.key);
    if(!(i>=0)||e.key.length!==1||names[i]!==e.key.toUpperCase()||e.code?.startsWith("Numpad")||
      e.altKey&&!letter&&(!mac||e.ctrlKey||e.metaKey||!e.code||printed(e)))return -1;
    const m=eventMask(e,i),chord=i*16+(letter?m:m&~(SHIFT|ALT)),k=eventKey(e);
    return chord===k*16+eventMask(e,k)||(e.ctrlKey||e.metaKey)&&fromCode.get(e.code)===i?-1:chord;
  }
  // Shift and the digit of a digit-row press that types something else (Shift+1 types ! on a US keyboard), or -1.
  const shiftedDigit=e=>e.shiftKey&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&e.code?.startsWith("Digit")&&!/^\d$/.test(e.key)?fromCode.get(e.code)*16+SHIFT:-1;
  // The symbol a US keyboard has where this press types another symbol or an accent, or -1. Letters go by what they type.
  function placed(e){
    const i=fromCode.get(e.code);
    return !(i>=0)||e.code.startsWith("Numpad")||names[i].length!==1||/[A-Z\d]/.test(names[i])||/^[a-z\d]$/i.test(e.key)?-1:i*16+eventMask(e,i);
  }
  // The chords that one keydown can stand for, in the order they are tried; -1 for none. First what the layout types,
  // and then the key it is typed with, where Ctrl, ⌘ or Alt is held. The key comes first with Ctrl or ⌘ and Shift, on
  // the digit row (Ctrl+3 is that also where 3 types ", but - zooms out), and (`own` 1) where the user bound it: that is
  // how Waffle 0.8.7 and earlier read and recorded a key. On the digit row what is typed comes first where the user bound
  // that (`own` -1).
  const READINGS=4;
  function reading(e,n,own){
    if(n===2)return shiftedDigit(e);
    if(n===3)return held(e)?placed(e):-1;
    const typed=typedChord(e),first=own===1||typed<0||held(e)&&(e.shiftKey||own!==-1&&e.code?.startsWith("Digit")&&e.key!=="-");
    if(n&&(typed<0||!held(e)&&!e.altKey))return -1;
    if(first===!!n)return typed;
    const k=eventKey(e);return k<0?-1:k*16+eventMask(e,k);
  }
  // Which of the two readings the user bound: 1 for the key, -1 for what it types, 0 for neither.
  function ownReading(map,e,test){
    const bound=n=>!!map.get(reading(e,n,1))?.any.some(r=>r.source==="user"&&test(r));
    return bound(0)?1:bound(1)?-1:0;
  }
  // The node of `map` for one keydown: of the first reading that has a command now, or else of the first with a node.
  function nodeFor(map,e,s,c,accept){
    const own=ownReading(map,e,r=>(!accept||accept(r))&&r.test(s,c));
    let first;
    for(let n=0;n<READINGS;n++){
      const at=map.get(reading(e,n,own));
      if(at&&live(at,s,c,accept))return at;
      first??=at;
    }
    return first;
  }

  // ---------------------------------------------------------------- key text
  const MOD_WORDS={mod:"mod",cmdorctrl:"mod",ctrl:CTRL,control:CTRL,"⌃":CTRL,shift:SHIFT,"⇧":SHIFT,alt:ALT,option:ALT,opt:ALT,"⌥":ALT,
    cmd:META,command:META,meta:META,super:META,win:META,"⌘":META};
  function parseChord(text){
    const parts=[];let rest=text;
    for(;;){const at=rest.indexOf("+",1);if(at<0){parts.push(rest);break;}parts.push(rest.slice(0,at));rest=rest.slice(at+1);}
    let mods=0,mod=false;
    for(const p of parts.slice(0,-1)){
      const w=MOD_WORDS[p.trim().toLowerCase()];
      if(w==="mod")mod=true;else if(w)mods|=w;else throw Error("Unknown modifier “"+p+"”.");
    }
    const last=parts.at(-1).trim(),lower=last.toLowerCase();
    let k=byName.get(aliases[lower]||lower);
    if(k===undefined&&last.length===1)k=fromKey.get(last);
    if(k===undefined||k<0)throw Error("Unknown key “"+last+"”.");
    if(shifted[k])mods&=~SHIFT;
    return {key:k,mods,mod};
  }
  // "Mod+K Mod+S", "P W", "P, W" and "Shift+F1" are all valid.
  function parse(text){
    const tokens=String(text??"").trim().split(/\s+/).filter(Boolean).map(t=>t.length>1&&t.endsWith(",")&&!t.endsWith("+,")?t.slice(0,-1):t);
    if(!tokens.length)throw Error("Empty key binding.");
    if(tokens.length>4)throw Error("A key sequence has at most four keys.");
    return tokens.map(parseChord);
  }
  function chordText(c){
    return [c.mod&&"Mod",c.mods&CTRL&&"Ctrl",c.mods&ALT&&"Alt",c.mods&SHIFT&&"Shift",c.mods&META&&"Meta",names[c.key]].filter(Boolean).join("+");
  }
  const normalize=text=>parse(text).map(chordText).join(" ");
  const ARROWS={Up:"↑",Down:"↓",Left:"←",Right:"→"};
  const MAC_KEYS={...ARROWS,Escape:"esc",Enter:"⏎",Tab:"⇥",Backspace:"⌫",Delete:"⌦",Home:"↖",End:"↘",PageUp:"⇞",PageDown:"⇟"};
  const PC_KEYS={...ARROWS,Escape:"Esc",PageUp:"PgUp",PageDown:"PgDn",Delete:"Del"};
  const MAC_WORDS={Enter:"Return",Backspace:"Delete",Delete:"Forward Delete"};
  const KEY_WORDS={Up:"Up Arrow",Down:"Down Arrow",Left:"Left Arrow",Right:"Right Arrow",PageUp:"Page Up",PageDown:"Page Down",ContextMenu:"Context Menu",
    "+":"Plus","-":"Minus","=":"Equal",",":"Comma",".":"Period","/":"Slash","\\":"Backslash","?":"Question Mark","*":"Asterisk",
    "'":"Apostrophe",'"':"Quotation Mark","`":"Backtick","[":"Left Bracket","]":"Right Bracket","{":"Left Brace","}":"Right Brace",
    "!":"Exclamation Mark","@":"At Sign","#":"Number Sign","$":"Dollar Sign","%":"Percent Sign","^":"Caret","&":"Ampersand",
    "(":"Left Parenthesis",")":"Right Parenthesis","_":"Underscore","|":"Vertical Bar",":":"Colon",";":"Semicolon","<":"Less Than",">":"Greater Than","~":"Tilde"};
  function chordKeys(c,spoken,spellComma=false){
    const key=spellComma&&names[c.key]===","?"Comma":names[c.key]||"", mods=c.mods|(c.mod?(mac?META:CTRL):0);
    if(mac&&!spoken){
      return [mods&CTRL&&"⌃",mods&ALT&&"⌥",mods&SHIFT&&"⇧",mods&META&&"⌘",MAC_KEYS[key]||key].filter(Boolean);
    }
    const k=spoken?(mac&&MAC_WORDS[key])||KEY_WORDS[key]||key:PC_KEYS[key]||key;
    const meta=mac?"Command":spoken&&pcMeta==="Win"?"Windows":pcMeta;
    return [mods&CTRL&&(spoken?"Control":"Ctrl"),mods&ALT&&(mac?"Option":"Alt"),mods&SHIFT&&"Shift",mods&META&&meta,k].filter(Boolean);
  }
  function displayKeys(text,spoken=false){
    if(text==null||text==="")return [];
    const mod=MOD_WORDS[String(text).trim().toLowerCase()];
    if(typeof mod==="number"||mod==="mod")return [chordKeys({mods:mod==="mod"?0:mod,mod:mod==="mod"},spoken)];
    try{
      const sequence=parse(text);
      return sequence.map(c=>chordKeys(c,spoken,sequence.length>1));
    }catch{return [[String(text)]];}
  }
  const joinKeys=(keys,spoken)=>keys.join(mac&&!spoken?"":"+");
  const displayParts=(text,spoken=false)=>displayKeys(text,spoken).map(keys=>joinKeys(keys,spoken));
  const display=(text,spoken=false)=>displayParts(text,spoken).join(spoken?", then ":", ");
  const label=(key,node)=>globalThis.WaffleShortcut.render(key,{node});
  // Recorder text for one keydown, or null for a lone modifier. `before`: as 0.8.7 reads the same press.
  function chordFromEvent(e,before=false){
    if(eventKey(e)<0)return null;
    // The name of the key that the press finds. One that already is the user's keeps its name, so the two show as a clash.
    const root=table().root,own=before?1:ownReading(root,e,()=>true);
    let n=before?READINGS:0;
    while(n<READINGS&&!root.has(reading(e,n,own)))n++;
    const chord=reading(e,n<READINGS?n:0,own),i=chord>>4,parts=[],primary=mac?META:CTRL;let m=chord&15;
    if(m&primary){parts.push("Mod");m&=~primary;}
    if(m&CTRL)parts.push("Ctrl");if(m&ALT)parts.push("Alt");if(m&SHIFT)parts.push("Shift");if(m&META)parts.push("Meta");
    parts.push(names[i]);return parts.join("+");
  }

  // ---------------------------------------------------------------- when
  // Grammar: || && ! ( ) and comparisons (== != >= <= > <). A bare word on the right of
  // == or != is a string: `tool == route`. Unknown names read the editor state by path.
  const VARS={
    pcb:s=>s.kind==="pcb",schematic:s=>s.kind==="schematic",kind:s=>s.kind,tool:s=>s.tool,
    routing:s=>s.tool==="route"||s.tool==="route-diffpair",placing:s=>!!s.interactive,interactive:s=>!!s.interactive,moving:s=>s.tool==="move-object",
    busRouting:s=>!!s.busRouting,
    selection:s=>!!s.selected||s.selectionCount>0,"selection.count":s=>s.selectionCount??(s.selected?1:0),
    tuning:s=>!!s.tuning&&typeof s.tool==="string"&&s.tool.startsWith("length-tune"),
    rotatable:s=>!!s.rotatable,corners:s=>!!s.corners,takesBack:s=>!!s.takesBack,allLocked:s=>!!s.allLocked,canvas:(s,c)=>c,view3d:s=>!!s.view3d,canProperties:s=>!!s.canProperties,cursorAt:s=>!!s.cursorAt,carrying:s=>!!s.carrying,dragging:s=>!!s.dragging,busy:s=>!!s.busy,
    suggestion:s=>s.suggestion??!!globalThis.WaffleRouteSuggest?.visible?.(),suggestTab:s=>s.suggestTab??!!globalThis.WaffleRouteSuggest?.tabAccepts?.(),
    focus:s=>s.focus||"",
    true:()=>true,false:()=>false
  };
  const whenCache=new Map(),CMP=["==","!=",">=","<=",">","<"];
  // A context as a tree: {or:[…]}, {and:[…]}, {not}, {cmp,left,right}, or a value {name}, {num}, {str}.
  // compileWhen runs it, whenText prints it and describeWhen words it, so the three cannot disagree.
  function parseWhen(src){
    src=String(src??"").trim();if(!src)return null;
    const tokens=[],re=/\s*(\(|\)|&&|\|\||!=|==|>=|<=|>|<|!|[A-Za-z_][\w.-]*|-?\d+(?:\.\d+)?|'[^']*'|"[^"]*")/y;
    let at=0;
    while(at<src.length){re.lastIndex=at;const m=re.exec(src);if(!m){if(/^\s*$/.test(src.slice(at)))break;throw Error("Cannot read context “"+src+"” at “"+src.slice(at).trim()+"”.");}tokens.push(m[1]);at=re.lastIndex;}
    let n=0;const peek=()=>tokens[n],next=()=>tokens[n++];
    function value(tok,literal){
      if(tok===undefined)throw Error("Context “"+src+"” ends early.");
      if(/^-?\d/.test(tok))return {num:Number(tok)};
      if(/^['"]/.test(tok))return {str:tok.slice(1,-1)};
      return literal?{str:tok}:{name:tok};
    }
    function atom(){
      const t=next();
      if(t==="("){const e=or();if(next()!==")")throw Error("Missing “)” in “"+src+"”.");return e;}
      if(t==="!")return {not:atom()};
      if(t===")"||t==="&&"||t==="||")throw Error("Unexpected “"+t+"” in “"+src+"”.");
      const left=value(t),op=peek();
      if(!CMP.includes(op))return left;
      next();return {cmp:op,left,right:value(next(),op==="=="||op==="!=")};
    }
    const chain=(op,key,sub)=>{const list=[sub()];while(peek()===op){next();list.push(sub());}return list.length>1?{[key]:list}:list[0];};
    const and=()=>chain("&&","and",atom),or=()=>chain("||","or",and);
    const tree=or();if(n<tokens.length)throw Error("Unexpected “"+tokens[n]+"” in “"+src+"”.");
    return tree;
  }
  function compileNode(e){
    if(e.or){const list=e.or.map(compileNode);return (s,c)=>list.some(f=>!!f(s,c));}
    if(e.and){const list=e.and.map(compileNode);return (s,c)=>list.every(f=>!!f(s,c));}
    if(e.not){const f=compileNode(e.not);return (s,c)=>!f(s,c);}
    if(e.cmp){
      const left=compileNode(e.left),right=compileNode(e.right);
      switch(e.cmp){
        case "==":return (s,c)=>left(s,c)==right(s,c);case "!=":return (s,c)=>left(s,c)!=right(s,c);
        case ">=":return (s,c)=>left(s,c)>=right(s,c);case "<=":return (s,c)=>left(s,c)<=right(s,c);
        case ">":return (s,c)=>left(s,c)>right(s,c);default:return (s,c)=>left(s,c)<right(s,c);
      }
    }
    if(e.name===undefined){const v=e.num??e.str;return ()=>v;}
    if(VARS[e.name])return VARS[e.name];
    const path=e.name.split(".");
    return s=>{let v=s;for(let i=0;i<path.length&&v!=null;i++)v=v[path[i]];return v===undefined&&s.__assume?true:v;};
  }
  // What is wrong with the names in a context, or "". A misspelt one reads as undefined and its key never fires.
  function strangeName(e){
    if(!e)return "";
    if(e.name!==undefined)return VARS[e.name]||WHEN_WORDS[e.name]||Object.hasOwn(contexts()[0],e.name.split(".")[0])?"":"Unknown context “"+e.name+"”.";
    return (e.or||e.and||[e.not,e.left,e.right]).map(strangeName).find(Boolean)||"";
  }
  // What cannot be read in a context, or names nothing the editor knows; "" when it is right.
  function whenProblem(src){try{return strangeName(parseWhen(src));}catch(e){/* silent: probe: the reason is the answer */return e.message;}}
  // A key and its context as written, normalized: `problem` says what is wrong, and without `key` it cannot be used.
  function readKey(text,when=""){
    try{const key=normalize(text);return {key,problem:strangeName(parseWhen(when))};}catch(e){/* silent: probe: the reason is the answer */return {key:"",problem:e.message};}
  }
  function compileWhen(src){
    src=String(src??"").trim();if(!src)return null;
    if(whenCache.has(src))return whenCache.get(src);
    const fn=compileNode(parseWhen(src)),test=(s,c)=>!!fn(s,c);whenCache.set(src,test);return test;
  }
  // The tree as source; `inside` is the binding strength around it (1 within &&, 2 after !).
  function whenText(e,inside=0){
    const group=(level,text)=>inside>level?"("+text+")":text;
    if(e.or)return group(0,e.or.map(x=>whenText(x,0)).join(" || "));
    if(e.and)return group(1,e.and.map(x=>whenText(x,1)).join(" && "));
    if(e.not)return "!"+whenText(e.not,2);
    if(e.cmp)return whenText(e.left,3)+" "+e.cmp+" "+(e.right.str!==undefined&&(e.cmp==="=="||e.cmp==="!=")&&/^[A-Za-z_][\w.-]*$/.test(e.right.str)?e.right.str:whenText(e.right,3));
    // A string has no escapes: quote it with the mark it does not hold.
    return e.name??(e.num!==undefined?String(e.num):e.str.includes("'")?'"'+e.str+'"':"'"+e.str+"'");
  }
  // A binding's whole context: the command's scope, then each clause of the binding's own context it
  // does not already hold. "pcb" and "pcb && !placing" give "pcb && !placing".
  function contextOf(scope,when){
    const clauses=[],seen=new Set();
    try{
      for(const src of [scope,when]){const e=parseWhen(src);if(e)for(const t of e.and||[e]){const text=whenText(t,1);if(!seen.has(text)){seen.add(text);clauses.push(t);}}}
    }catch{/* silent: probe: a condition that does not parse is shown as written */return [scope,when].filter(Boolean).join(" && ");}
    return clauses.length?whenText(clauses.length>1?{and:clauses}:clauses[0]):"";
  }
  // ---------------------------------------------------------------- when, in words
  const WHEN_WORDS={pcb:"on boards","!pcb":"not on boards",schematic:"on schematics","!schematic":"not on schematics",
    routing:"while routing","!routing":"not routing",placing:"while placing","!placing":"not placing",interactive:"while a tool is active","!interactive":"no tool active",
    moving:"while moving","!moving":"not moving",selection:"something selected","!selection":"nothing selected",canvas:"canvas focused","!canvas":"outside the canvas",
    rotatable:"selection can rotate","!rotatable":"nothing to rotate",corners:"while drawing corners","!corners":"not drawing corners",takesBack:"with a point to take back","!takesBack":"no point to take back",allLocked:"selection locked","!allLocked":"selection not locked",tuning:"while length tuning","!tuning":"not tuning",canProperties:"tool has properties","!canProperties":"tool has no properties",
    suggestion:"route ghost shown",suggestTab:"route ghost takes the Properties key",busRouting:"while routing a bus",cursorAt:"keyboard cursor shown","!cursorAt":"no keyboard cursor",dragging:"while dragging","!dragging":"not dragging",carrying:"while moving or placing objects","!carrying":"not moving or placing objects",busy:"while a tool or a drag is under way","!busy":"no tool or drag under way",
    view3d:"in 3D view","!view3d":"outside 3D view",sticky:"while objects follow the pointer","!sticky":"no objects following the pointer",true:"always",false:"never"};
  const TOOL_WORDS={select:"Select",route:"Route",via:"Via",place:"Place",pan:"Pan",label:"Label",measure:"Measure","move-object":"Move"};
  // Lists that run their own keymap commands (registerCommand `focus`).
  const FOCUS_WORDS={library:"in the Library list",views:"in the Saved views list",slides:"in the Slides strip"};
  const COUNT_WORDS={">":"more than ","<":"fewer than ",">=":"at least ","<=":"at most ","==":"exactly ","!=":"not exactly "};
  const isKind=t=>/^(pcb|schematic)$/.test((t.not||t).name);
  // One clause in words. Inside a group (`nested`), && reads "and"; a negated group reads "unless …".
  // An || group `beside` other clauses reads "either … or …", so its grouping stays visible.
  function clauseWords(e,nested,beside){
    if(e.or)return (beside?"either ":"")+e.or.map(x=>clauseWords(x,true,false)).join(" or ");
    if(e.and)return e.and.map(x=>clauseWords(x,true,true)).join(nested?" and ":", ");
    if(e.not?.or)return e.not.or.map(x=>clauseWords({not:x},true,false)).join(nested?" and ":", ");
    if(e.not)return e.not.name!==undefined?WHEN_WORDS["!"+e.not.name]||"not "+clauseWords(e.not,true,false):"unless "+clauseWords(e.not,true,false);
    if(e.cmp){
      const name=e.left.name,right=e.right.str??e.right.num??e.right.name,eq=e.cmp==="=="||e.cmp==="!=";
      if(name==="tool"&&eq)return (e.cmp==="=="?"with the ":"not with the ")+(TOOL_WORDS[right]||right)+" tool";
      if(name==="focus"&&e.cmp==="==")return FOCUS_WORDS[right]||"in the "+right+" list";
      if(name==="selection.count"&&e.right.num!==undefined)return COUNT_WORDS[e.cmp]+right+" selected";
      return clauseWords(e.left,true,false)+({"==":" is ","!=":" is not ",">":" above ","<":" below ",">=":" at least ","<=":" at most "})[e.cmp]+right;
    }
    return e.name!==undefined?WHEN_WORDS[e.name]||e.name:String(e.num??e.str);
  }
  // "pcb && !placing" → "On boards, not placing"; "pcb && (placing || dragging)" → "On boards, either while placing or while dragging".
  function describeWhen(src){
    let e;try{e=parseWhen(src);}catch{/* silent: probe: a condition that does not parse is shown as written */return String(src??"").trim();}
    if(!e)return "";
    const text=(e.or||[e]).map(alt=>{const terms=alt.and||[alt];
      return [...terms.filter(isKind),...terms.filter(t=>!isKind(t))].map(t=>clauseWords(t,false,terms.length>1)).join(", ");}).join(" or ");
    return text.charAt(0).toUpperCase()+text.slice(1);
  }

  // ---------------------------------------------------------------- commands
  // [id, title, category, extra]. `action`/`param` default to the id; `titles` name the
  // command per editor; `short` labels it in the sequence hint. `palette` opens that entrance.
  // A command with `focus` (registerCommand) belongs to one focused list, such as the Library's:
  // its context gains `focus == <name>`, the editor never dispatches it, and that list runs it
  // through focusBinding(). Its single keys may reuse editor keys without a conflict.
  // reach: the furthest place from the drawing where the command's key still works (WaffleEditorKeys finds the place the
  // keyboard is in); a list unless stated. Delete stops at the drawing: in a list it would remove what the list does not show.
  const REACH=Object.fromEntries(["drawing","lists","tools","views","fields","dialogs"].map((name,i)=>[name,i]));
  // edits: what the command changes at once, for the editor to end a live operation first (editor.js ready): the
  // selection, a turn (of the selection, or of what is being moved), the document as it stands, or a document setting such as the grid.
  // needs: what the command needs from the selection, by name here or, in a module, as such a pair: [what to say otherwise,
  // the test of the editor's selectionFacts]. It is the one answer to "can it act now", asked by the menu bar, the toolbars,
  // the context menu, the palette and the command itself (editor.js act). A command without it needs nothing, or asks for
  // its object once started.
  // The tools that place, route, arrange or measure on a board need one in front first, however they are started: none
  // opens it for the user. (The windows about a board, its checks and its outputs do.)
  const NO_BOARD="Open a board layout first.";
  const BOARD_TOOLS=new RegExp("^(?:"+["via","via-fence","fence-.+","pcb-(?:pad|fill|region|polygon|pour-cutout|line|keepout-.+|arc-.+|dim-.+)",
    "polygon-(?:pour|slice|combine|subtract)","repour(?:-selected)?","measure-(?:primitives|selected)","board-(?:edit-vertices|cutout-.+)","rooms?-.+",
    "arrange-.+","autoplace-proposal","plan-power-planes","place-(?:support|decoupling|terminations)","designators-place","teardrops","split-region","add-bend-line","add-stiffener",
    "(?:pin|gate)-swap","swap-optimise","route-(?:diffpair|bus|multi|corridor|gloss|retrace|tabs|tabs-trapezoid)","bus-(?:tune-group|reroute)",
    "diffpair-(?:retrace|gloss)","length-tune.*","phase-tune-static","autoroute(?:-.+)?","unroute-.+","delete-net-copper","fanout","logo","waffle-.+"].join("|")+")$");
  // The commands about the whole project. all: it starts once every member of a folder project has been read
  // (folder-project-ui.js workflow). main: it runs in the main window, which has the project: a detached window, which has one
  // document, hands it over (editor.js handOver, project-window-client.js). board, sheet: it opens the project's board (a
  // sheet) when none is in front, so it starts once one has been read, and a detached window without one hands it over. here: with the document and the selection
  // it was started on.
  const PROJECT_COMMANDS=[
    ["all main here","compare connectivity compile erc bom annotate annotate-quiet annotate-force annotate-reset mcp eco eco-reverse output-jobs pcb-annotate board-channel-overrides sync-settings multichannel mc-sync"],
    ["all","fab fab-outputs"],
    ["board here","rules import-rules rule-sets fabProfiles drc testpoint-manager stackup import-stackup viaTemplates via-stubs xsignal-wizard length pour-manager blocks board-shape board-dimensions board-cutouts board-wizard mcad-panel si-analysis pdn-analysis thermal-current-check thermal-map gerber-overlay fab fab-outputs step export-dxf export-ipc356 export-idf export-idx-baseline export-idx-changes export-idx-response import-dxf import-idx import-enclosure import-step-outline footprint-wizard panelize split-counterpart"],
    ["sheet here","generic-part generic-connector generic-placeholder generic-resistor generic-capacitor generic-polarised generic-electrolytic generic-inductor generic-ferrite generic-diode generic-led generic-crystal generic-fuse generic-testpoint generic-jumper split-counterpart"],
    ["main here","print export-pdf export netlist-view panelize symbols project-connection-scope sch-hierarchy-up sch-hierarchy-down sch-sync-entries sch-parameter-manager sch-update-cross-refs sch-clear-cross-refs drawing-templates variants check-design find-replace split-counterpart sheet-overview revisions revision-new revision-release revision-compare review-changes diff-compare diff-compare-with file-history history-panel object-history simulate simulate-op simulate-dc simulate-ac simulate-tran simulate-noise export-altium export-netlist-csv export-netlist-kicad export-netlist-protel"],
    ["main","new new-from-template open start-page tutorial recover close-project next-project prev-project reopen-document save-as save-project-zip discard-import-data import-altium import-report add-schematic add-pcb add-drawing add-existing collab-live changes-since-opened history history-working project-history compare-branches merge-files merge-conflicts git-commit git-merge-driver butter.savedViews.present butter.savedViews.step butter.savedViews.export-pdf butter.slides.start butter.slides.step butter.slides.resume butter.slides.stop butter.slides.present butter.slides.export-pdf pptx.exportSlides"]
  ].map(([needs,actions])=>[needs.split(" "),new Set(actions.split(" "))]);
  const wholeProject=(action,need)=>PROJECT_COMMANDS.some(([needs,actions])=>needs.includes(need)&&actions.has(action));
  // Whether a detached window with a document of this kind hands the command over.
  const handsOver=(action,kind)=>wholeProject(action,"main")||kind!=="pcb"&&wholeProject(action,"board")||kind!=="schematic"&&wholeProject(action,"sheet");
  const some=f=>f.items.length>0;
  const SELECTION={
    some:[f=>f.textOf?"This text belongs to "+f.textOf+". Drag it to move it, or hide it in Properties.":"Select an object first.",some],
    shown:["Select an object first.",f=>some(f)||f.kind!=="pcb"&&f.kind!=="schematic"],
    one:["Select one object to rename.",f=>f.items.length===1],
    several:["Select two or more objects.",f=>f.items.length>1],
    part:["Select a component first.",f=>f.parts.length>0],
    parts:["Select two or more components to swap.",f=>f.parts.length>1],
    designators:["Select components to place their designators, or nothing to place every designator.",f=>!some(f)||f.parts.length>0],
    sheetSymbol:["Select a sheet symbol, or double-click one.",f=>f.primary?.kind==="sheetsymbol"],
    pour:["Select a polygon pour first.",f=>f.pours.length>0],
    samePours:["Select two or more polygon pours on the same layer and net.",f=>f.pours.length>1&&f.pours.every(p=>p.layer===f.pours[0].layer&&(p.net||"")===(f.pours[0].net||""))],
    union:["The selection has no union.",f=>[...f.unions].some(Boolean)],
    unionAndMore:["Select a union member and the objects to add.",f=>f.unions.size>1],
    lengths:["Select tracks or lines to measure their length.",f=>f.items.some(i=>(i.kind==="track"||i.kind==="graphic")&&i.points&&!i.fill&&!i.dimension)],
    net:["Select an object on a net first.",f=>!!f.net],
    boardNet:["Select a track or via on a net first.",f=>!!f.net],
    checkNet:["Select an object on a net or highlight a net to run DRC.",f=>f.kind!=="pcb"||!!f.net||f.parts.some(p=>Object.values(p.pinNets||{}).some(Boolean))],
    probe:["Select a component, pin or net to cross-probe.",f=>f.parts.length>0||!!f.net],
    history:["Select a part, net or track to see its history.",f=>some(f)||!!f.highlight],
    turn:[f=>!some(f)&&!f.held?"Select objects to rotate.":!f.held&&f.stays||"Nothing here rotates.",f=>f.turns],
    flip:["Select components to flip.",f=>f.kind!=="pcb"||some(f)||f.held],
    mirror:["Select parts, wires or graphics to mirror. While placing or dragging, press {mirror-x} or {mirror-y}.",f=>f.kind!=="schematic"||some(f)||f.held],
    corridor:["Select a room's components, or one closed shape or region, to route in.",f=>some(f)||f.corridor]
  };
  const nudge=(d,v,n)=>({action:d,param:v.map(x=>x*n),repeatable:true,...(d==="nudge"?{edits:"selection",needs:"some"}:{})});
  const BUILTIN=[
    ["new","New project…","File",{reach:"views"}],["open","Open…","File",{reach:"views"}],["import-altium","Import Altium project or document…","File"],["import-report","Import report","Reports"],["save","Save project","File",{reach:"fields"}],["close-project","Close project","File"],
    ["fab","Fabrication outputs…","File"],["output-jobs","Release…","File"],["gerber-viewer","Gerber viewer","File"],["gerber-overlay","Gerber overlay","View",{when:"pcb"}],["gerber-diff","Compare Gerbers","Project"],["print","Print…","File",{reach:"dialogs"}],["export-pdf","Export PDF…","File",{reach:"dialogs"}],["export","Export design…","File"],["export-altium","Export Altium project (ASCII, preview)…","File"],["export-schlib","Export Altium symbol library (.SchLib)…","File"],["export-pcblib","Export Altium footprint library (.PcbLib)…","File"],["export-kicad-sym","Export KiCad symbol library (.kicad_sym)…","File"],["export-kicad-mod","Export KiCad footprint library (.kicad_mod)…","File"],
    ["undo","Undo","Edit",{repeatable:true,reach:"tools"}],["redo","Redo","Edit",{repeatable:true,reach:"tools"}],["cut","Cut","Edit",{edits:"selection",needs:"some",reach:"drawing"}],["copy","Copy","Edit",{needs:"some"}],["paste","Paste","Edit"],
    ["duplicate","Duplicate","Edit",{edits:"selection",needs:"some"}],["select-all","Select all","Edit"],["deselect","Deselect all","Edit"],
    ["delete","Delete selection","Edit",{edits:"selection",needs:"some",reach:"drawing"}],["rotate","Rotate selection","Edit",{edits:"turn",needs:"turn",palette:false}],
    ["mirror-x","Mirror horizontally","Edit",{when:"schematic",short:"Mirror X",edits:"turn",needs:"mirror"}],["mirror-y","Mirror vertically","Edit",{when:"schematic",short:"Mirror Y",edits:"turn",needs:"mirror"}],
    ["find","Find in project…","Edit",{short:"Find",palette:"find"}],["search","Quick search…","View",{short:"Quick search",palette:"",reach:"views"}],["find-text","Find text…","Edit",{when:"schematic"}],["find-replace","Find and replace text…","Edit"],["paste-special","Paste special…","Edit"],["paste-array","Paste array…","Edit"],
    ["rubber-stamp","Rubber stamp (paste until Escape)","Edit"],["clipboard-picker","Clipboard history (paste an earlier copy)…","Edit",{short:"Clipboard history"}],["sch-auto-increment","Toggle auto-increment on placement","Place",{when:"schematic"}],
    ["rotate-ccw","Rotate anticlockwise","Edit",{edits:"turn",needs:"turn"}],["rotate-cw","Rotate clockwise","Edit",{edits:"turn",needs:"turn"}],
    ["move-object","Move object","Edit"],
    ["align-left","Align left","Edit",{edits:"selection",needs:"several"}],["align-right","Align right","Edit",{edits:"selection",needs:"several"}],["align-top","Align top","Edit",{edits:"selection",needs:"several"}],["align-bottom","Align bottom","Edit",{edits:"selection",needs:"several"}],
    ["align-hcenter","Align horizontal centres","Edit",{edits:"selection",needs:"several"}],["align-vcenter","Align vertical centres","Edit",{edits:"selection",needs:"several"}],
    ["distribute-h","Distribute horizontally","Edit",{edits:"selection",needs:"several"}],["distribute-v","Distribute vertically","Edit",{edits:"selection",needs:"several"}],["align-grid","Align to grid","Edit",{edits:"selection",needs:"some"}],
    ["make-row","Make row at pitch…","Edit",{edits:"selection",needs:"several"}],["make-column","Make column at pitch…","Edit",{edits:"selection",needs:"several"}],
    ["lasso-select","Lasso select","Edit",{short:"Lasso"}],["pin-swap","Interactive pin/gate swap","Tools",{when:"pcb",short:"Pin swap"}],
    ["gate-swap","Interactive gate (part) swap","Tools",{when:"pcb",short:"Gate swap"}],["swap-optimise","Automatic net/pin optimiser…","Tools",{when:"pcb",short:"Pin optimiser"}],
    ["flip-side","Flip to other side","Edit",{when:"pcb",short:"Flip side",edits:"turn",needs:"flip"}],["find-similar","Find similar objects…","Edit",{when:"pcb || schematic",needs:"some"}],
    ["lock","Lock selection","Edit",{when:"pcb",edits:"selection",needs:"some"}],["unlock","Unlock selection","Edit",{when:"pcb",edits:"selection",needs:"some"}],
    ["union-create","Create union from selection","Edit",{when:"pcb",edits:"selection",needs:"several"}],["union-add","Add selection to union","Edit",{when:"pcb",edits:"selection",needs:"unionAndMore"}],["union-break","Break union","Edit",{when:"pcb",edits:"selection",needs:"union"}],
    ["flip-board","Flip board view","View",{when:"pcb",short:"Flip board"}],["hud","Toggle heads-up display","View",{when:"pcb"}],
    ["snap-object","Toggle object snap","View",{when:"pcb"}],["snap-options","Snap options…","View",{when:"pcb"}],["customise-active-bar","Customise active bar…","View"],["customise-status-bar","Customise status bar…","View"],
    ["symbol-wizard","Symbol wizard (from a pin table)…","Tools",{short:"Symbol wizard"}],["teardrops","Teardrops…","Tools",{when:"pcb",short:"Teardrops",edits:"document"}],["arrange-rect","Arrange within rectangle","Tools",{when:"pcb",needs:"part"}],["autoplace-proposal","Auto place (proposal)…","Tools",{when:"pcb",short:"Auto place"}],["plan-power-planes","Plan power planes…","Tools",{when:"pcb",short:"Power planes"}],["pdn-analysis","PDN analyser (DC voltage drop, current density)…","Tools",{when:"pcb",short:"PDN analyser"}],["calculators","Calculators (track width, via, impedance, E-series …)","Tools",{short:"Calculators"}],["pour-manager","Polygon pour manager (pours panel)","Design",{when:"pcb",short:"Pours"}],
    ["smart-guides","Toggle smart guides","View"],
    ["designators-place","Auto-place designators","Tools",{when:"pcb",edits:"document",needs:"designators"}],["designators-follow","Designators follow moved parts","Tools",{when:"pcb"}],["split-wire","Split wire","Edit",{when:"schematic"}],["escape","Cancel / end current stage","Edit"],
    ["swap-components","Swap selected components","Edit",{short:"Swap components",edits:"selection",needs:"parts"}],
    ["swap-components-origin","Swap selected components by origin","Edit",{short:"Swap by origin",edits:"selection",needs:"parts"}],
    ["swap-variant","Cycle footprint variant","Edit",{short:"Next footprint variant",edits:"selection",needs:"part"}],
    ["swap-variant-back","Cycle footprint variant backwards","Edit",{short:"Previous footprint variant",edits:"selection",needs:"part"}],
    ["swap-variant-pick","Change footprint…","Edit",{short:"Footprint variant",edits:"selection",needs:"part"}],
    ["swap-library","Replace with library part…","Edit",{short:"Library part",edits:"selection",needs:"part"}],
    ["nudge-left","Nudge selection left","Edit",nudge("nudge",[-1,0],1)],["nudge-right","Nudge selection right","Edit",nudge("nudge",[1,0],1)],
    ["nudge-up","Nudge selection up","Edit",nudge("nudge",[0,-1],1)],["nudge-down","Nudge selection down","Edit",nudge("nudge",[0,1],1)],
    ["nudge-left-10","Nudge selection left ×10","Edit",nudge("nudge",[-1,0],10)],["nudge-right-10","Nudge selection right ×10","Edit",nudge("nudge",[1,0],10)],
    ["nudge-up-10","Nudge selection up ×10","Edit",nudge("nudge",[0,-1],10)],["nudge-down-10","Nudge selection down ×10","Edit",nudge("nudge",[0,1],10)],
    ["library","Place component","Place",{short:"Component"}],["quick-place","Quick place component…","Place",{palette:"library"}],["library-catalogue","Component catalogue…","Place",{short:"Catalogue"}],["route","Route","Place",{titles:{pcb:"Route track",schematic:"Wire"}}],
    ["start-wire","Start wire at cursor","Place",{when:"schematic"}],
    ["via","Place via","Place",{when:"pcb",short:"Via"}],["label","Place label","Place",{titles:{pcb:"String",schematic:"Net label"}}],
    ["junction","Place junction","Place",{when:"schematic",short:"Junction"}],["select","Select tool","Place"],
    ["sch-power","Place power port…","Place",{when:"schematic",short:"Power port"}],["sch-port","Place port…","Place",{when:"schematic",short:"Port"}],
    ["sch-offsheet","Place off-sheet connector…","Place",{when:"schematic",short:"Off-sheet connector"}],
    ["sch-sheet-symbol","Place sheet symbol…","Place",{when:"schematic",short:"Sheet symbol"}],["sch-sheet-entry","Place sheet entry","Place",{when:"schematic",short:"Sheet entry"}],
    ["sch-bus","Place bus","Place",{when:"schematic",short:"Bus"}],["sch-bus-entry","Place bus entry","Place",{when:"schematic",short:"Bus entry"}],
    ["sch-noerc","Place generic no ERC","Place",{when:"schematic",short:"Generic no ERC"}],["sch-text","Place text string…","Place",{when:"schematic",short:"Text string"}],
    ["sch-frame","Place frame","Place",{when:"schematic",short:"Frame"}],
    ["sch-textframe","Place text frame","Place",{when:"schematic",short:"Text frame"}],["sch-note","Place note","Place",{when:"schematic",short:"Note"}],["sch-calculation","Place calculation","Place",{when:"schematic",short:"Calculation"}],
    ["sch-line","Draw line","Place",{when:"schematic",short:"Line"}],["sch-rect","Draw rectangle","Place",{when:"schematic",short:"Rectangle"}],
    ["sch-arc","Draw arc","Place",{when:"schematic",short:"Arc"}],["sch-polygon","Draw polygon","Place",{when:"schematic",short:"Polygon"}],
    ["sch-image","Place image…","Place",{when:"schematic",short:"Image"}],
    ["sch-hierarchy-up","Up hierarchy (parent sheet)","Tools",{when:"schematic",short:"Up hierarchy"}],
    ["sch-hierarchy-down","Down hierarchy (child sheet)","Tools",{when:"schematic",short:"Down hierarchy",needs:"sheetSymbol"}],
    ["sch-sync-entries","Synchronise sheet entries and ports…","Design",{when:"schematic"}],
    ["sch-hop-overs","Toggle hop-over wire crossings","View",{when:"schematic",edits:"setting"}],
    ["route-diffpair","Interactive differential pair routing","Place",{when:"pcb",short:"Differential pair"}],
    ["polygon-pour","Place polygon pour…","Place",{when:"pcb",short:"Polygon pour"}],
    ["pcb-pour-cutout","Place polygon pour cutout","Place",{when:"pcb",short:"Pour cutout"}],
    ["pcb-pad","Place pad","Place",{when:"pcb",short:"Pad"}],["pcb-fill","Place fill","Place",{when:"pcb",short:"Fill"}],
    ["pcb-region","Place solid region","Place",{when:"pcb",short:"Solid region"}],["pcb-line","Place line","Place",{when:"pcb",short:"Line"}],
    ["pcb-arc-center","Place arc (centre)","Place",{when:"pcb",short:"Arc (centre)"}],["pcb-arc-edge","Place arc (edge)","Place",{when:"pcb",short:"Arc (edge)"}],
    ["pcb-arc-3pt","Place arc (3 points)","Place",{when:"pcb",short:"Arc (any angle)"}],
    ["pcb-keepout-track","Place keepout track","Place",{when:"pcb",short:"Track"}],["pcb-keepout-arc","Place keepout arc","Place",{when:"pcb",short:"Arc"}],
    ["pcb-keepout-fill","Place keepout fill","Place",{when:"pcb",short:"Fill"}],["pcb-keepout-region","Place keepout region","Place",{when:"pcb",short:"Solid region"}],
    ["pcb-dim-linear","Place linear dimension","Place",{when:"pcb",short:"Linear"}],["pcb-dim-aligned","Place aligned dimension","Place",{when:"pcb",short:"Aligned"}],
    ["pcb-dim-radial","Place radial dimension","Place",{when:"pcb",short:"Radial"}],["pcb-dim-angular","Place angular dimension","Place",{when:"pcb",short:"Angular"}],
    ["measure-primitives","Measure primitives (edge-to-edge clearance)","Reports",{when:"pcb",short:"Measure primitives"}],
    ["measure-selected","Measure selected objects","Reports",{when:"pcb",needs:"lengths"}],
    ["board-edit-vertices","Edit board shape vertices","Design",{when:"pcb",short:"Edit board shape"}],
    ["board-cutouts","Board cutouts…","Design",{when:"pcb",short:"Board cutouts"}],
    ["board-cutout-rect","Place rectangular board cutout","Design",{when:"pcb",short:"Rectangular cutout"}],
    ["board-cutout-poly","Place polygonal board cutout","Design",{when:"pcb",short:"Polygonal cutout"}],
    ["room-rect","Place rectangular room","Design",{when:"pcb"}],["room-poly","Place polygonal room","Design",{when:"pcb"}],["room-edit-vertices","Edit room shape vertices","Design",{when:"pcb"}],
    ["split-region","Split region","Design",{when:"pcb"}],["add-bend-line","Add bend line","Design",{when:"pcb"}],["add-stiffener","Add stiffener","Design",{when:"pcb"}],
    ["keep-routing","Keep routing","Routing"],
    ["route-conflict","Cycle routing conflict mode","Routing",{when:"pcb"}],
    ["route-gloss-effort","Cycle gloss effort (weak, strong, off)","Routing",{when:"pcb"}],
    ["route-follow","Toggle following the cursor's path while routing","Routing",{when:"pcb"}],
    ["route-layer-next","Next routing layer","Routing",{when:"pcb"}],["route-layer-prev","Previous routing layer","Routing",{when:"pcb"}],
    ["route-via","Add via while routing","Routing",{when:"pcb"}],
    ["route-width","Next track width","Routing",{when:"pcb",param:1}],["route-width-prev","Previous track width","Routing",{when:"pcb",action:"route-width",param:-1}],
    ["route-via-size","Next via size","Routing",{when:"pcb",param:1}],["route-via-size-prev","Previous via size","Routing",{when:"pcb",action:"route-via-size",param:-1}],
    ["route-arc-larger","Larger arc radius","Routing",{when:"pcb",action:"route-arc",param:1}],["route-arc-smaller","Smaller arc radius","Routing",{when:"pcb",action:"route-arc",param:-1}],["route-bend","Turn the next corner","Routing"],
    ["route-mode","Cycle 90°, 45° and free-angle modes","Routing"],["route-back","Retract last routing click","Routing",{repeatable:true}],
    ["tool-properties","Edit tool properties","Routing"],
    ["length-tune","Interactive length tuning","Routing",{when:"pcb",short:"Length tuning"}],
    ["length-tune-pair","Interactive diff pair length tuning","Routing",{when:"pcb",short:"Diff pair length tuning"}],
    ["length-tune-skew","Diff pair skew tuning","Routing",{when:"pcb",short:"Skew tuning"}],
    ["length","Length manager…","Routing",{when:"pcb"}],
    // Keys inside a live tuning session; each calls executeKey("length-key", key).
    ["length-amplitude-down","Length tuning: amplitude −","Routing",{action:"length-key",param:"1",repeatable:true}],
    ["length-amplitude-up","Length tuning: amplitude +","Routing",{action:"length-key",param:"2",repeatable:true}],
    ["length-gap-down","Length tuning: gap −","Routing",{action:"length-key",param:"3",repeatable:true}],
    ["length-gap-up","Length tuning: gap +","Routing",{action:"length-key",param:"4",repeatable:true}],
    ["length-miter-down","Length tuning: mitre −","Routing",{action:"length-key",param:",",repeatable:true}],
    ["length-miter-up","Length tuning: mitre +","Routing",{action:"length-key",param:".",repeatable:true}],
    ["length-properties","Length tuning: properties","Routing",{action:"length-key",param:"Tab"}],
    ["length-rounding-down","Length tuning: sawtooth rounding −","Routing",{action:"length-key",param:"[",repeatable:true}],
    ["length-rounding-up","Length tuning: sawtooth rounding +","Routing",{action:"length-key",param:"]",repeatable:true}],
    ["length-tune-phase","Interactive phase tuning","Routing",{when:"pcb",short:"Phase tuning"}],
    ["phase-tune-static","Static phase matching (pairs in matched-length groups)","Routing",{when:"pcb",edits:"document"}],
    ["route-autoshrink","Toggle diff pair auto-shrink","Routing",{when:"pcb"}],
    ["route-transition","Cycle width/gap transitions (mitred, rounded, step)","Routing",{when:"pcb"}],
    ["diffpair-retrace","Retrace differential pair…","Routing",{when:"pcb",edits:"document"}],
    ["diffpair-gloss","Smooth pair width and gap transitions","Routing",{when:"pcb",edits:"document"}],
    ["route-gloss","Gloss selected tracks","Routing",{when:"pcb",edits:"document"}],["route-retrace","Retrace selected tracks","Routing",{when:"pcb",edits:"document"}],
    ["route-tabs","Add T tabs (tabbed routing)","Routing",{when:"pcb",edits:"document"}],
    ["route-tabs-trapezoid","Add trapezoid tabs (tabbed routing)","Routing",{when:"pcb",edits:"document"}],
    ["drag-reroute-toggle","Toggle re-route on component drag","Routing",{when:"pcb"}],
    ["route-corridor","Toggle routing inside a room or closed shape","Routing",{when:"pcb",short:"Route in corridor",needs:"corridor"}],
    ["place-at-pointer","Place at cursor","Cursor"],["select-at-pointer","Select at cursor","Cursor"],
    ["cursor-left","Step cursor left","Cursor",nudge("cursor-step",[-1,0],1)],["cursor-right","Step cursor right","Cursor",nudge("cursor-step",[1,0],1)],
    ["cursor-up","Step cursor up","Cursor",nudge("cursor-step",[0,-1],1)],["cursor-down","Step cursor down","Cursor",nudge("cursor-step",[0,1],1)],
    ["cursor-left-10","Step cursor left ×10","Cursor",nudge("cursor-step",[-1,0],10)],["cursor-right-10","Step cursor right ×10","Cursor",nudge("cursor-step",[1,0],10)],
    ["cursor-up-10","Step cursor up ×10","Cursor",nudge("cursor-step",[0,-1],10)],["cursor-down-10","Step cursor down ×10","Cursor",nudge("cursor-step",[0,1],10)],
    ["fit","Fit design","View"],["fit-objects","Fit objects","View",{titles:{pcb:"Fit board"}}],["fit-document","Fit document","View",{nativeKey:"0"}],
    ["zoom-in","Zoom in","View",{repeatable:true}],["zoom-out","Zoom out","View",{repeatable:true}],
    ["zoom-in-pointer","Zoom in at cursor","View",{action:"zoom-at",param:1.25,repeatable:true}],
    ["zoom-out-pointer","Zoom out at cursor","View",{action:"zoom-at",param:1/1.25,repeatable:true}],
    ["zoom-in-pointer-fine","Zoom in at cursor (fine)","View",{action:"zoom-at",param:1.1,repeatable:true}],
    ["zoom-out-pointer-fine","Zoom out at cursor (fine)","View",{action:"zoom-at",param:1/1.1,repeatable:true}],
    ["pan","Pan tool","View"],["pan-hold","Pan (hold and drag)","View"],["grid","Toggle visible grid","View"],
    ["grid-next","Next snap spacing","View",{edits:"setting"}],["grid-prev","Previous snap spacing","View",{action:"grid-next",param:-1}],
    ["grid-picker","Choose snap spacing…","View",{edits:"setting"}],["grid-custom","Set custom snap spacing…","View",{edits:"setting"}],
    ["toggle-units","Toggle units (mil / mm)","View"],["measure","Measure distance","View"],
    ["layer-controls","Layer controls","View",{when:"pcb"}],["view-config","View configuration…","View",{when:"pcb"}],["view-planning","Board planning mode","View",{when:"pcb"}],["view-2d","2D layout mode","View",{when:"pcb"}],["view-3d","3D layout mode","View",{when:"pcb"}],
    ["view3d-top","3D: view from top","View",{when:"pcb"}],["view3d-bottom","3D: view from bottom","View",{when:"pcb"}],["view3d-flip","3D: flip board","View",{when:"pcb"}],
    ["layer-mode","Cycle single-layer view","View",{when:"pcb"}],["unrouted","Show unrouted connections","View"],
    ["insert-palette","Insert or search…","Place",{palette:"insert",reach:"views"}],
    ["command-palette","Show all commands (quick search)","View",{short:"Quick search",palette:"command",reach:"fields"}],
    ["goto-object","Jump to object…","View",{short:"Object",palette:"@",reach:"views"}],["goto-location","Jump to location…","View",{short:"Location",palette:":"}],["command-bar","Coordinate entry (x X Y, ix, iy)…","Edit",{short:"Coordinate entry"}],
    ["net-colours","Net colour override","View",{when:"pcb"}],
    ["cross-probe","Cross probe to the other document","Tools",{needs:"probe"}],["cross-select","Cross select mode","Tools"],["context-menu","Object context menu","Edit"],
    ["select-net","Select net","Edit"],["highlight-net","Highlight net","View",{needs:"net"}],["net-properties","Net properties","View",{needs:"net"}],["delete-net-copper","Delete net copper (un-route net)","Routing",{when:"pcb",edits:"document",needs:"boardNet"}],
    // Altium muscle memory (altium-keys.js and editor.js): layer stepping, preset choosers, pick tools, Un-Route scopes.
    ["layer-next","Next layer","View",{when:"pcb",short:"Next layer"}],["layer-prev","Previous layer","View",{when:"pcb",short:"Previous layer"}],
    ["layer-signal-next","Next signal layer","View",{when:"pcb",short:"Next signal layer"}],
    ["route-width-pick","Choose track width…","Routing",{when:"pcb",short:"Track width"}],["route-via-pick","Choose via size…","Routing",{when:"pcb",short:"Via size"}],
    ["delete-pick","Delete objects by clicking","Edit",{short:"Delete"}],
    ["select-inside","Select inside area","Edit",{short:"Inside area"}],["select-outside","Select outside area","Edit",{short:"Outside area"}],
    ["move-selection","Move selection","Edit",{short:"Move selection",needs:"some"}],["drag-object","Drag object","Edit",{short:"Drag"}],
    ["unroute-all","Un-route all","Routing",{when:"pcb",short:"All",edits:"document"}],["unroute-connection","Un-route connection","Routing",{when:"pcb",short:"Connection",edits:"document"}],
    ["unroute-component","Un-route component","Routing",{when:"pcb",short:"Component",edits:"document"}],["unroute-room","Un-route room","Routing",{when:"pcb",short:"Room",edits:"document"}],
    // Altium chords part 2 (altium-tools.js), split-pane focus (split-tabs.js) and Design › Simulate (sim-menu.js).
    ["select-touching","Select touching line","Edit",{short:"Touching line"}],["select-connection","Select connection","Edit",{when:"pcb",short:"Connection"}],
    ["select-physical","Select physical connection","Edit",{when:"pcb",short:"Physical connection"}],["align-dialog","Align objects…","Edit",{short:"Align…",edits:"selection",needs:"several"}],
    ["spacing-h-more","Increase horizontal spacing","Edit",{when:"pcb",edits:"selection",needs:"several"}],["spacing-h-less","Decrease horizontal spacing","Edit",{when:"pcb",edits:"selection",needs:"several"}],
    ["spacing-v-more","Increase vertical spacing","Edit",{when:"pcb",edits:"selection",needs:"several"}],["spacing-v-less","Decrease vertical spacing","Edit",{when:"pcb",edits:"selection",needs:"several"}],
    ["autoroute-room","Auto route room…","Routing",{when:"pcb",short:"Room",edits:"document"}],
    ["move-corner-mode","Corner mode while moving","Edit"],["move-properties","Properties of the moving object","Edit"],
    ["focus-pane-next","Focus next pane","Window",{reach:"views"}],["focus-pane-prev","Focus previous pane","Window",{reach:"views"}],["focus-pane-other","Focus other pane (cycle)","Window",{reach:"views"}],
    ["focus-part-next","Focus next part (side bars, panes, bottom panel)","Window",{short:"Next part",reach:"fields"}],["focus-part-prev","Focus previous part","Window",{short:"Previous part",reach:"fields"}],
    ["move-panel","Move panel…","Window"],["zen-mode","Zen mode (maximise the canvas)","Window",{short:"Zen mode",reach:"views"}],
    ["layout-save","Save current layout…","Window"],["layout-manage","Manage layouts…","Window"],["layout-default","Layout: Default","Window"],
    ["layout-schematic","Layout: Schematic capture","Window"],["layout-pcb","Layout: PCB routing","Window"],["layout-review","Layout: Review","Window"],
    ["layout-auto","Switch layout by document kind","Window"],
    ["simulate","Mixed sim (SPICE simulation panel)","Design",{when:"schematic",short:"Mixed sim"}],["simulate-op","Simulate: operating point","Design",{when:"schematic"}],
    ["simulate-dc","Simulate: DC sweep","Design",{when:"schematic"}],["simulate-ac","Simulate: AC analysis","Design",{when:"schematic"}],["simulate-tran","Simulate: transient analysis","Design",{when:"schematic"}],
    ["autoroute-all","Auto route all…","Routing",{when:"pcb",short:"All",edits:"document"}],["autoroute-net","Auto route net…","Routing",{when:"pcb",short:"Net",edits:"document"}],
    ["autoroute-connection","Auto route connection…","Routing",{when:"pcb",short:"Connection",edits:"document"}],["autoroute-component","Auto route component…","Routing",{when:"pcb",short:"Component",edits:"document"}],
    ["autoroute-area","Auto route area…","Routing",{when:"pcb",short:"Area",edits:"document"}],["fanout","Fanout…","Routing",{when:"pcb",short:"Fanout",edits:"document"}],
    ["whats-new","What's new","Help"],["component-classes","Component classes…","Design",{when:"pcb"}],
    ["drc-online","Online DRC","Tools",{when:"pcb"}],["drc-check-net","Run DRC on net","Tools",{when:"pcb",needs:"checkNet"}],["drc-clear","Clear DRC markers","Tools",{when:"pcb"}],["drc-next","Next violation","Tools",{short:"Next violation"}],["drc-prev","Previous violation","Tools",{short:"Previous violation"}],["insights-panel","List design insights","Tools"],["insights-next","Next design insight","Tools",{short:"Next insight"}],["insights-prev","Previous design insight","Tools",{short:"Previous insight"}],["insights-markers","Show design insights","View"],
    ["nets-panel","Nets panel","Window"],["signals-panel","Signals panel","Window"],["navigator-panel","Navigator panel","Window"],["comments-panel","Comments panel","Window"],["clipboard-panel","Clipboard panel","Window"],["history-panel","History panel (undo steps, local history)","Window"],["comments-show","Show comment pins","View"],["query-panel","Filter panel (query)","Window"],["design-query-panel","Query panel","Window"],["query-clear","Clear filter and net highlight","View"],["layer-sets","Layer sets…","View",{when:"pcb"}],["pcb-list","List panel (SCH list / PCB list)","Window"],
    ["split-toggle","Split editor / close split","Window",{reach:"views"}],["split-right","Split right","Window"],["split-down","Split down","Window"],
    ["split-close","Close split","Window",{reach:"views"}],["split-counterpart","Split with counterpart (board or schematic)","Window",{titles:{pcb:"Split with schematic",schematic:"Split with board"},short:"Split with counterpart",reach:"views"}],["split-follow","Follow selection in the other pane","Window",{short:"Follow"}],["toggle-left","Projects panel","Window",{reach:"views"}],["toggle-right","Properties panel","Window",{reach:"views"}],["components-panel","Components panel","Window"],["messages","Messages panel","Window",{reach:"views"}],
    ["rules","Design rules…","Design",{short:"Design rules"}],["stackup","Layer stack manager…","Design"],
    ["drc","Design rule check…","Tools"],["repour","Repour all polygons","Tools",{when:"pcb",short:"Repour all",edits:"document"}],["repour-selected","Repour selected polygons","Tools",{when:"pcb",short:"Repour selected",needs:"pour"}],["polygon-slice","Slice polygon pour","Tools",{when:"pcb",short:"Slice polygon"}],["polygon-combine","Combine selected polygons","Tools",{when:"pcb",short:"Combine polygons",edits:"selection",needs:"samePours"}],["polygon-subtract","Subtract polygons from selected","Tools",{when:"pcb",short:"Subtract polygons",edits:"document",needs:"pour"}],["annotate","Annotate schematics…","Tools"],["annotate-quiet","Annotate schematics quietly","Tools",{when:"schematic",short:"Annotate quietly",edits:"document"}],["annotate-force","Force annotate all schematics","Tools",{when:"schematic",short:"Force annotate",edits:"document"}],["annotate-reset","Reset schematic designators","Tools",{when:"schematic",short:"Reset designators",edits:"document"}],["keyboard-shortcuts","Keyboard shortcuts…","Tools",{reach:"views"}],
    ["compile","Validate project (compile)","Project"],["erc","Error reporting options…","Project"],["add-schematic","Add schematic sheet…","Project"],
    ["add-pcb","Add PCB layout…","Project"],["add-existing","Add existing document to project…","Project"],["rename-document","Rename document…","Project"],["eco","Update PCB document (ECO)…","Project",{short:"Update PCB"}],["eco-reverse","Update schematics from PCB…","Project",{short:"Update schematics"}],
    ["compare","Change table…","Project"],["revisions","Board revisions…","Project"],["revision-release","Release revision…","Project"],["revision-new","Start a new revision…","Project"],["revision-compare","Compare with a revision…","Project"],["review-changes","Changes since last save","Project"],["compare-branches","Compare branches…","Project"],["changes-since-opened","What changed since I last opened","Project"],["project-history","Project history","Project"],["file-history","File history","Project"],["object-history","Show history of this object","Project",{needs:"history"}],["merge-conflicts","Resolve merge conflicts…","Project"],["merge-files","Merge three files…","Project"],["git-merge-driver","Set up Git merge driver…","Project"],["diff-compare","Compare…","Project"],["diff-compare-with","Compare with…","Project"],["comment-add","Add comment","Project"],["comment-add-area","Add area comment","Project"],["comment-mode","Annotate mode (comment on objects and areas)","Project",{short:"Annotate"}],["symbols","Symbol preferences…","Project"],["blocks","Layout blocks…","Project"],
    ["history","History","Project",{reach:"views"}],["history-object","History of selected object","Project",{action:"object-history",needs:"history"}],
    ["connectivity","Connectivity review…","Project"],["sheet-overview","Sheet overview","Project"],["mcp","AI integration…","Project"],["bom","Bill of materials…","Reports"],
    // Camera (camera.js), selection memory (selection-memory.js) and the minimap (minimap.js); all lazy.
    ["camera-pan-left","Pan view left","View",{repeatable:true,short:"Pan left"}],["camera-pan-left-fast","Pan view left (fast)","View",{repeatable:true,short:"Pan left fast"}],["camera-pan-right","Pan view right","View",{repeatable:true,short:"Pan right"}],["camera-pan-right-fast","Pan view right (fast)","View",{repeatable:true,short:"Pan right fast"}],
    ["camera-pan-up","Pan view up","View",{repeatable:true,short:"Pan up"}],["camera-pan-up-fast","Pan view up (fast)","View",{repeatable:true,short:"Pan up fast"}],["camera-pan-down","Pan view down","View",{repeatable:true,short:"Pan down"}],["camera-pan-down-fast","Pan view down (fast)","View",{repeatable:true,short:"Pan down fast"}],
    ["view-back","Previous view","View"],["view-forward","Next view","View"],["jump-alert","Jump to last alert","View",{short:"Last alert"}],
    ["minimap","Minimap","View"],["selection-memory","Selection memory panel","Window"],
    ["camera-store-1","Save view 1","View",{short:"Mark view 1"}],["camera-recall-1","Go to saved view 1","View",{short:"Saved view 1"}],["selmem-store-1","Store selection in memory 1","Edit"],["selmem-add-1","Add selection to memory 1","Edit",{needs:"some"}],["selmem-recall-1","Recall selection memory 1 (twice: fly to it)","Edit"],
    ["camera-store-2","Save view 2","View",{short:"Mark view 2"}],["camera-recall-2","Go to saved view 2","View",{short:"Saved view 2"}],["selmem-store-2","Store selection in memory 2","Edit"],["selmem-add-2","Add selection to memory 2","Edit",{needs:"some"}],["selmem-recall-2","Recall selection memory 2 (twice: fly to it)","Edit"],
    ["camera-store-3","Save view 3","View",{short:"Mark view 3"}],["camera-recall-3","Go to saved view 3","View",{short:"Saved view 3"}],["selmem-store-3","Store selection in memory 3","Edit"],["selmem-add-3","Add selection to memory 3","Edit",{needs:"some"}],["selmem-recall-3","Recall selection memory 3 (twice: fly to it)","Edit"],
    ["camera-store-4","Save view 4","View",{short:"Mark view 4"}],["camera-recall-4","Go to saved view 4","View",{short:"Saved view 4"}],["selmem-store-4","Store selection in memory 4","Edit"],["selmem-add-4","Add selection to memory 4","Edit",{needs:"some"}],["selmem-recall-4","Recall selection memory 4 (twice: fly to it)","Edit"],
    ["camera-store-5","Save view 5","View",{short:"Mark view 5"}],["camera-recall-5","Go to saved view 5","View",{short:"Saved view 5"}],["selmem-store-5","Store selection in memory 5","Edit"],["selmem-add-5","Add selection to memory 5","Edit",{needs:"some"}],["selmem-recall-5","Recall selection memory 5 (twice: fly to it)","Edit"],
    ["camera-store-6","Save view 6","View",{short:"Mark view 6"}],["camera-recall-6","Go to saved view 6","View",{short:"Saved view 6"}],["selmem-store-6","Store selection in memory 6","Edit"],["selmem-add-6","Add selection to memory 6","Edit",{needs:"some"}],["selmem-recall-6","Recall selection memory 6 (twice: fly to it)","Edit"],
    ["camera-store-7","Save view 7","View",{short:"Mark view 7"}],["camera-recall-7","Go to saved view 7","View",{short:"Saved view 7"}],["selmem-store-7","Store selection in memory 7","Edit"],["selmem-add-7","Add selection to memory 7","Edit",{needs:"some"}],["selmem-recall-7","Recall selection memory 7 (twice: fly to it)","Edit"],
    ["camera-store-8","Save view 8","View",{short:"Mark view 8"}],["camera-recall-8","Go to saved view 8","View",{short:"Saved view 8"}],["selmem-store-8","Store selection in memory 8","Edit"],["selmem-add-8","Add selection to memory 8","Edit",{needs:"some"}],["selmem-recall-8","Recall selection memory 8 (twice: fly to it)","Edit"],
    ["camera-store-9","Save view 9","View",{short:"Mark view 9"}],["camera-recall-9","Go to saved view 9","View",{short:"Saved view 9"}],["selmem-store-9","Store selection in memory 9","Edit"],["selmem-add-9","Add selection to memory 9","Edit",{needs:"some"}],["selmem-recall-9","Recall selection memory 9 (twice: fly to it)","Edit"],
    // VS Code-style workbench commands (vscode-keys.js, theme-picker.js, theme-editor.js; lazy).
    ["quick-open","Quick open (documents and recent files)…","View",{short:"Quick open",palette:"files",reach:"views"}],["theme-picker","Colour theme…","View",{short:"Colour theme",reach:"views"}],
    ["theme-editor","Customise theme…","View",{short:"Customise theme"}],["doc-next","Next document (quick switcher)","Window",{reach:"views"}],["doc-prev","Previous document (quick switcher)","Window",{reach:"views"}],["next-project","Next project","Window"],["prev-project","Previous project","Window"],
    ["close-document","Close document tab","Window",{reach:"fields"}],["reopen-document","Reopen closed document tab","Window",{reach:"views"}],["focus-projects","Focus the projects panel","Window",{reach:"views"}],
    ["focus-extensions","Show extensions","Window",{action:"extensions",reach:"views"}],["toggle-console","Toggle the scripting console","Window",{action:"scripting-console",reach:"views"}],
    ["rename-object","Rename designator or net","Edit",{short:"Rename",needs:"one"}],["cheatsheet","Keyboard cheat sheet (overlay)","Help",{short:"Cheat sheet",reach:"views"}],
    ["shortcuts","Keyboard shortcut cheat sheet","Help",{reach:"views"}],["about","About Waffle","Help"],["licenses","Licences","Help"],["tutorial","Your first board tutorial","Help",{short:"Tutorial"}]
  ];
  const CATEGORIES=["File","Edit","Place","Routing","Cursor","View","Window","Design","Tools","Project","Reports","Help","Extensions"];
  const commands=new Map();
  let commandOrder=0;
  // The needs by action: every row of an action has the same.
  let needing=null;
  const needs=()=>needing??=new Map([...commands.values()].filter(c=>c.needs).map(c=>[c.action,c.needs]));
  // "" when the command can act on this document and selection, else what to tell the user.
  function refusal(action,facts){
    if(facts.kind!=="pcb"&&BOARD_TOOLS.test(action))return NO_BOARD;
    const [say,test]=needs().get(action)||[];
    return !test||test(facts)?"":phrase(typeof say==="function"?say(facts):say,{kind:facts.kind});
  }

  function addCommand(spec,builtin){
    const focus=typeof spec.focus==="string"&&/^[A-Za-z_][\w-]*$/.test(spec.focus)?spec.focus:"";
    const when=contextOf(focus&&"focus == "+focus,spec.when),action=spec.action??spec.id,own=typeof spec.run==="function"?spec.run:null;
    // A command that runs itself never reaches the editor's action switch, so it asks the main window here.
    const run=own&&handsOver(action)?param=>globalThis.WaffleNavHost?.handOver?.(action,param,()=>run(param))||own(param):own;
    const cmd={id:spec.id,title:String(spec.title||spec.id),category:spec.category||"Extensions",when,focus,
      action,param:spec.param,repeatable:!!spec.repeatable,short:spec.short,
      titles:spec.titles||null,icon:spec.icon,edits:spec.edits||"",nativeKey:spec.nativeKey||"",run,priority:!!spec.priority,keysFrom:spec.keysFrom,owner:spec.owner||"",palette:builtin?spec.palette:spec.palette===false?false:undefined,builtin,order:commandOrder++};
    cmd.reach=REACH[spec.reach||"lists"];cmd.needs=typeof spec.needs==="string"?SELECTION[spec.needs]:spec.needs;
    if(cmd.reach===undefined||spec.needs&&!cmd.needs)throw Error("Command "+spec.id+" names an unknown reach or need.");
    cmd.whenTest=compileWhen(cmd.when);
    commands.set(cmd.id,cmd);needing=null;return cmd;
  }
  for(const [id,title,category,extra] of BUILTIN)addCommand({id,title,category,...extra},true);
  const fitDocument=commands.get("fit-document");
  const documentFitBinding=["Mod+"+fitDocument.nativeKey,fitDocument.id];

  // Default bindings in hint order: [keys, command, when, hint label, any Shift, extra]. `extra` marks a row added or
  // changed since 0.8.7: `was` is the key it had there, "" for none, and `wasWhen` its context there, each where it differs.
  // On Mac, keep Ctrl+W/M/H distinct from the system's Command+W/M/H.
  const NEW={was:""},NUDGE="(canvas || view3d) && selection",NUDGED={wasWhen:"canvas && selection"},ROUTING={wasWhen:"routing"};
  // The rows that Altium-style and Waffle Classic share, by name.
  const G={
    place:[
      ["P W","route","schematic","Wire"],["P P","library","schematic"],["P N","label","schematic","Net label"],["P J","junction","schematic"],
      ["P T","route","pcb","Route track"],["P V","via","pcb"],["P C","library","pcb"],["P S","label","pcb","String"],
      ["P I","route-diffpair","pcb"],["P G","polygon-pour","pcb"],
      ["P P","pcb-pad","pcb"],["P F","pcb-fill","pcb"],["P R","pcb-region","pcb"],["P L","pcb-line","pcb"],
      ["P A","pcb-arc-center","pcb"],["P E","pcb-arc-edge","pcb"],["P N","pcb-arc-3pt","pcb"],
      ["P K T","pcb-keepout-track","pcb"],["P K A","pcb-keepout-arc","pcb"],["P K F","pcb-keepout-fill","pcb"],["P K R","pcb-keepout-region","pcb"],
      ["P D L","pcb-dim-linear","pcb"],["P D G","pcb-dim-aligned","pcb"],["P D R","pcb-dim-radial","pcb"],["P D A","pcb-dim-angular","pcb"]
    ],
    sheet:[
      ["P O","sch-power","schematic"],["P R","sch-port","schematic"],["P C","sch-offsheet","schematic"],
      ["P S","sch-sheet-symbol","schematic"],["P A","sch-sheet-entry","schematic"],["P B","sch-bus","schematic"],
      ["P U","sch-bus-entry","schematic"],["P V N","sch-noerc","schematic"],["P T","sch-text","schematic"],
      ["P F","sch-textframe","schematic"],["P D N","sch-note","schematic"],["P D L","sch-line","schematic"],
      ["P D R","sch-rect","schematic"],["P D A","sch-arc","schematic"],["P D Y","sch-polygon","schematic"],
      ["P D G","sch-image","schematic"],["T H","sch-hierarchy-up","schematic"],
      ["V F","fit-objects","","Fit objects"],["V D","fit-document"],["V B","flip-board","pcb"],["M M","move-object"],
      ["X A","deselect","!schematic || !placing && !carrying && !dragging",{wasWhen:"!schematic || !placing && !dragging"}]
    ],
    mirror:[
      ...["x","y"].map(axis=>[axis.toUpperCase(),"mirror-"+axis,"schematic && (placing || carrying)",{wasWhen:"schematic && (placing || dragging)"}])
    ],
    tune:[
      ["T R","length-tune"],["T I","length-tune-pair","","Diff pair tuning"],
      ["T G A","repour","pcb"],["T W S","swap-components"],["T W F","swap-variant-pick"],["T W L","swap-library"],["T E","teardrops","pcb"]
    ],
    tools:[
      ["T D","drc","","Design rule check"],["T C","cross-probe","","Cross probe"],["T A A","annotate","schematic","Annotate schematics"],["T G M","pour-manager","pcb","Polygon manager"],
      ["D K","stackup","pcb","Layer stack manager"],["D U","eco","","Update PCB document"],["D C","component-classes","pcb","Classes"]
    ],
    fit:[
      ["Mod+PageDown","fit-document","pcb"],["Mod+PageDown","fit-objects","schematic"],["Mod+\\","split-toggle"],["Mod+Alt+\\","split-counterpart"]
    ],
    edit:[
      ["Mod+S","save"],["Mod+O","open"],["Mod+Z","undo"],["Mod+Shift+Z","redo"],["Mod+Y","redo"],["Mod+Alt+Z","history"],["Mod+C","copy"],["Mod+V","paste"],["Mod+X","cut"],
      ["Mod+A","select-all"],["S L","lasso-select","!placing"],["T W P","pin-swap","pcb"],["T W G","gate-swap","pcb"],["T W O","swap-optimise","pcb"]
    ],
    swap:[
      ["Mod+Alt+S","swap-components"],["Alt+F","swap-variant"],["Alt+Shift+F","swap-variant-pick"],
      ["Shift+F1","shortcuts"],["?","shortcuts"]
    ],
    jump:[
      ["J C","goto-object","","Component / net"],["J L","goto-location"],
      ["N","unrouted","pcb && !placing"],["F5","net-colours","pcb"]
    ],
    turn:[
      ["Escape","escape","",null,true],
      ["Space","route-bend","routing || corners",ROUTING],["Shift+Space","route-mode","routing || corners",ROUTING],
      ["Space","rotate-ccw","rotatable && !routing"],["Shift+Space","rotate-cw","rotatable && !routing"],
      ["Space","pan-hold","!routing && !corners",{wasWhen:"!routing && !rotatable"}],["Tab","tool-properties","canvas && canProperties"]
    ],
    pointer:[
      ["Enter","place-at-pointer","canvas && placing",null,true],["Enter","select-at-pointer","canvas && !placing && cursorAt && tool == select",null,true],
      ["Shift+F10","context-menu","canvas"],["ContextMenu","context-menu","canvas"]
    ],
    tuning:[
      ["3","length-gap-down","tuning"],["4","length-gap-up","tuning"],["Tab","length-properties","tuning"],
      ["[","length-rounding-down","tuning"],["]","length-rounding-up","tuning"]
    ],
    tuningPairs:[["1","length-amplitude-down","tuning"],["2","length-amplitude-up","tuning"],[",","length-miter-down","tuning"],[".","length-miter-up","tuning"]],
    route:[
      // Interactive routing (Altium): Shift+R conflict mode, 2 via, 3 width, 4 via size, , . arc radius.
      ["Shift+R","route-conflict","routing"],["2","route-via","routing"],["3","route-width","routing"],
      ["4","route-via-size","routing"],[".","route-arc-larger","routing"],[",","route-arc-smaller","routing"]
    ],
    remove:[
      ...["Backspace","Delete"].map(key=>[key,"route-back","routing || corners",null,true,ROUTING]),
      ...["Backspace","Delete"].map(key=>[key,"delete","!placing && selection || takesBack",null,true,{wasWhen:"!placing && selection"}])
    ],
    zoom:[
      ["PageUp","zoom-in-pointer"],["PageDown","zoom-out-pointer"],
      ["Shift+PageUp","zoom-in-pointer","!pcb"],["Shift+PageDown","zoom-out-pointer","!pcb"],
      ["Shift+PageUp","zoom-in-pointer-fine","pcb"],["Shift+PageDown","zoom-out-pointer-fine","pcb"]
    ],
    keys:[
      ["L","flip-side","pcb && (carrying || view3d && selection)",{wasWhen:"pcb && (moving || tool == place || dragging || view3d && selection)"}],
      ["L","view-config","pcb && !placing && !carrying && !(view3d && selection)",{wasWhen:"pcb && !placing && !dragging && !(view3d && selection)"}],
      ["L","label","!pcb && !placing && !carrying && !dragging",{wasWhen:"!pcb && !placing"}],
      ["Shift+F","find-similar","(pcb || schematic) && selection && !placing"],["Shift+H","hud","pcb"],["Shift+E","snap-object","pcb"],["F12","query-panel"],["Shift+C","query-clear"],["Shift+S","layer-mode","pcb"],["Shift+G","grid-prev","!pcb"],
      ["W","route","!routing"],["H","pan"],["F","fit","!view3d"],["G","grid-picker","pcb"],["G","grid-next","!pcb"],["Q","toggle-units"]
    ],
    views:[
      ...["planning","2d","3d"].map((view,i)=>[i+1+"","view-"+view,"pcb && !routing && !tuning && !placing"]),
      ["0","view3d-top","view3d"],["9","view3d-bottom","view3d"],["F","view3d-flip","view3d"]
    ],
    moving:[
      ["Shift+Space","move-corner-mode","(dragging || carrying) && !routing && !rotatable",{wasWhen:"(dragging || sticky) && !routing && !rotatable"}],
      ["Tab","move-properties","canvas && busy && !canProperties && !tuning",{wasWhen:"canvas && (dragging || sticky) && !canProperties && !tuning"}]
    ]
  };
  const arrows=rows=>["Left","Right","Up","Down"].flatMap(K=>rows(K,K.toLowerCase()));
  // Rows of two sequences, by their last key: E S and S, E G and A.
  const under=(keys,rows)=>rows.map(([key,...row])=>[keys+" "+key,...row]);
  const AREAS=[["I","select-inside","!placing"],["O","select-outside","!placing"],["N","select-net","!placing","Net"],["L","lasso-select","!placing"],["A","select-all","!placing","All"]];
  const TOUCHING=[["T","select-touching","!placing"],["C","select-connection","pcb && !placing"],["P","select-physical","pcb && !placing"]];
  const ALIGN=[["L","align-left","","Left"],["R","align-right","","Right"],["C","align-hcenter","","Horizontal centers"],["D","distribute-h"],["T","align-top","","Top"],
    ["B","align-bottom","","Bottom"],["V","align-vcenter","","Vertical centers"],["I","distribute-v"],["G","align-grid"]];
  const DEFAULTS=[
    ...G.place,
    ["Mod+Shift+M","measure-primitives","pcb"],["D S E","board-edit-vertices","pcb"],
    ...G.sheet,
    ...G.mirror,["Mod+F","find"],["Mod+R","rubber-stamp"],["Mod+Alt+V","clipboard-picker"],["Mod+Alt+C","diff-compare"],["D R","rules",null,"Design rules"],
    ...G.tune,
    // Altium defaults (scripts/reachability.py lists the ones still missing): Tools » Design Rule Check,
    // Cross Probe, Annotate, Polygon Manager; Design » Layer Stack Manager, Update PCB, Classes.
    ...G.tools,
    ["Ctrl+M","measure"],["Ctrl+W","start-wire","schematic"],["Ctrl+W","route","pcb && !routing"],["Ctrl+W","keep-routing","pcb && routing"],
    ["Mod+L","view-config","pcb"],
    ...G.fit,
    ["Mod+Shift+G","grid","schematic"],["Mod+G","grid-custom"],
    ["Mod+Shift+L","align-left","selection"],["Mod+Shift+R","align-right","selection"],["Mod+Shift+T","align-top","selection"],
    ["Mod+Shift+B","align-bottom","selection"],["Mod+Shift+H","distribute-h","selection"],["Mod+Shift+V","distribute-v","selection"],
    ["Mod+Shift+D","align-grid","selection"],
    ...arrows((K,d)=>[["Mod+"+K,"nudge-"+d,NUDGE,NUDGED],["Mod+Shift+"+K,"nudge-"+d+"-10",NUDGE,NUDGED]]),
    ...G.edit,["Mod+P","quick-open"],
    ...G.swap,
    ["Mod+Shift+P","command-palette"],["F1","command-palette"],["/","search"],...G.jump,["F8","drc-next"],["Shift+F8","drc-prev"],["Alt+F8","insights-next"],["Mod+F8","insights-next","",NEW],["Shift+Alt+F8","insights-prev"],["Mod+Shift+F8","insights-prev","",NEW],...G.turn,...G.pointer,
    // Altium changes the amplitude with , and . and the mitre with 1 and 2.
    [",","length-amplitude-down","tuning",{was:"1"}],[".","length-amplitude-up","tuning",{was:"2"}],["1","length-miter-down","tuning",{was:","}],["2","length-miter-up","tuning",{was:"."}],
    ...G.tuning,...G.route,
    ...arrows((K,d)=>[[K,"cursor-"+d,"canvas && (selection || placing)"],["Shift+"+K,"cursor-"+d+"-10","canvas && (selection || placing)"],
      [K,"camera-pan-"+d,"canvas && !selection && !placing"],["Shift+"+K,"camera-pan-"+d+"-fast","canvas && !selection && !placing"]]),
    ...G.remove,
    ...G.zoom,
    ...G.keys,...G.views,
    // ---- Altium chord pass (the Waffle Classic preset, keymap-presets.js, keeps the table from before it)
    // Reports: R M measure distance, R P measure primitives, R S measure selected objects, R B bill of materials.
    ["R M","measure"],["R P","measure-primitives","pcb"],["R S","measure-selected","pcb"],["R B","bom","","Bill of materials"],
    // Layers (numpad + − *; plain + and − too). Schematics keep + / − for zoom.
    ["+","layer-next","pcb"],["-","layer-prev","pcb"],["*","layer-signal-next","pcb"],["+","zoom-in","!pcb"],["-","zoom-out","!pcb"],
    ["Shift+W","route-width-pick","routing"],["Shift+V","route-via-pick","routing"],
    ["Mod+Shift+G","route-gloss-effort","routing"],["Mod+Shift+G","grid-custom","pcb && !routing",NEW],["Mod+Alt+G","route-gloss","pcb",NEW],
    ["5","route-follow","routing"],["Shift+F","route-follow","routing",NEW],
    ["Shift+F12","pcb-list","",NEW],["Mod+E","snap-options","pcb",NEW],["Ctrl+Q","selection-memory","",NEW], // ⌘Q quits
    ["Ctrl+H","select-net","pcb"],["Ctrl+H","find-replace","schematic"],["Mod+Shift+F","find-replace"],["Mod+D","duplicate"],
    // Edit: E D delete by clicking, E S select…, E M move….
    ["E D","delete-pick","!placing"],...under("E S",AREAS),
    ["E M M","move-object","!placing","Move"],["E M S","move-selection","!placing"],["E M D","drag-object","!placing"],
    // Select and Move.
    ...under("S",AREAS.filter(([key])=>key!=="L")),
    ["M S","move-selection"],["M D","drag-object"],
    // Align (Edit » Align). On boards A A and A F also run Auto Route All and Fanout.
    ...under("A",ALIGN),["A A","autoroute-all","pcb","Auto route all"],["A F","fanout","pcb"],
    // Project: C C compile.
    ["C C","compile","","Compile"],["C M","comment-mode","","Annotate (comment mode)"],
    // Route: U T, U I, U R, U A (Auto Route…), U U (Un-Route…).
    ["U T","route","pcb","Interactive routing"],["U I","route-diffpair","pcb"],["U R","length-tune","pcb"],
    ["U A A","autoroute-all","pcb"],["U A N","autoroute-net","pcb"],["U A C","autoroute-connection","pcb"],
    ["U A O","autoroute-component","pcb"],["U A R","autoroute-area","pcb"],["U A F","fanout","pcb"],
    ["U U A","unroute-all","pcb"],["U U N","delete-net-copper","pcb","Net"],["U U C","unroute-connection","pcb"],
    ["U U O","unroute-component","pcb"],["U U R","unroute-room","pcb"],
    // Altium chords part 2: S T / S C / S P, Edit » Align (E G …; A A on sheets), U A M; Shift+Space and Tab while moving;
    // pane focus as in VS Code (Mod+K ←/→; F6 / Shift+F6 cycle parts), Mod+K Z Zen mode.
    ...under("S",TOUCHING),...under("E S",TOUCHING),["E G A","align-dialog"],...under("E G",ALIGN),["A A","align-dialog","schematic"],
    ["U A M","autoroute-room","pcb"],
    ...G.moving,
    ["Mod+K Right","focus-pane-next"],["Mod+K Left","focus-pane-prev"],["F6","focus-part-next"],["Shift+F6","focus-part-prev"],["Mod+K Z","zen-mode"],["Alt+F5","zen-mode","",NEW],["F9","simulate","schematic",NEW],
    // Camera (docs/shortcuts.md): Alt+←/→ (and the mouse thumb buttons) step the view history; J E jumps to the
    // last alert; J 1…9 go to a saved view (Altium's Jump menu), J M 1…9 mark (save) one. Selection memory is
    // Mod+1…9 store, Shift+1…9 (Altium) or Mod+Shift+1…9 add, Alt+1…9 recall (twice flies there); plain 1…3 stay Altium's
    // view modes. On boards Shift+8 stays *, the next signal layer.
    ["Alt+Left","view-back","!view3d"],["Alt+Right","view-forward","!view3d"],["J E","jump-alert"],
    ...[1,2,3,4,5,6,7,8,9].flatMap(n=>[["J "+n,"camera-recall-"+n],["J M "+n,"camera-store-"+n],
      ["Mod+"+n,"selmem-store-"+n],["Shift+"+n,"selmem-add-"+n,n===8?"!pcb":"",NEW],["Mod+Shift+"+n,"selmem-add-"+n],["Alt+"+n,"selmem-recall-"+n]]),
    // VS Code layer (docs/shortcuts.md "VS Code keys"): only keys Altium leaves free. Mod+P (print), Mod+G (grid),
    // Ctrl+W (route) and Mod+Shift+T (align top) keep their Altium meaning here; the VS Code-like preset takes them.
    ["Mod+B","toggle-left"],["Mod+Alt+B","toggle-right"],["Mod+J","messages"],["Mod+K Mod+S","keyboard-shortcuts"],["Mod+K Mod+T","theme-picker"],
    ["Mod+Shift+O","goto-object"],["Mod+Shift+E","focus-projects"],["Mod+Shift+X","focus-extensions"],["Ctrl+`","toggle-console"],
    ["Ctrl+Tab","doc-next"],["Ctrl+Shift+Tab","doc-prev"],["Mod+Alt+Right","doc-next"],["Mod+Alt+Left","doc-prev"],["Mod+F4","close-document"],
    ["F2","rename-object","!placing"],["Mod+=","zoom-in"],["Mod++","zoom-in","",NEW],["Mod+-","zoom-out"],documentFitBinding,["Mod+N","new"],["Mod+K W","split-close"],
    ["Mod+?","cheatsheet"],["Mod+Shift+/","cheatsheet"],
    // One-click schematic annotation chords (Altium: Tools » Annotation).
    ["T A Q","annotate-quiet","schematic"],["T A F","annotate-force","schematic","Force annotate all"],["T A R","annotate-reset","schematic"],
    // Polygon pour cutout placement (Altium: Place » Polygon Pour Cutout).
    ["P Y","pcb-pour-cutout","pcb","Polygon pour cutout"],
    // Polygon pour boolean actions (Altium: Tools » Polygon Pours).
    ["T G S","polygon-slice","pcb"],
    ["T G C","polygon-combine","pcb"],
    ["T G U","polygon-subtract","pcb"]
  ];
  function table0(list){
    const m=new Map();
    list.forEach((row,order)=>{
      const last=row.at(-1),marked=typeof last==="object"&&last,[key,id,when,label,anyShift]=marked?row.slice(0,-1):row,{lead,was,wasWhen}=marked||{};
      if(!m.has(id))m.set(id,[]);
      m.get(id).push({key,when:when||"",label:label||undefined,anyShift:!!anyShift,order,lead:!!lead,...((was??wasWhen)!==undefined&&{was:was??key,wasWhen})});
    });
    return m;
  }
  const defaults=table0(DEFAULTS);
  // Sequence-prefix names for the status bar hint.
  const PREFIX_NAMES={"J":"Jump","P D":"Drawing tools","P V":"Directives","P":"Place","V":"View","M":"Move","X":"Deselect","D":"Design","T":"Tools","T W":"Swap","T A":"Annotation","S":"Select","T G":"Polygon pours","P K":"Keepout","D S":"Board shape",
    "R":"Reports","E":"Edit","E S":"Select","E M":"Move","A":"Align","C":"Project","U":"Route","U A":"Auto route","U U":"Un-route","E G":"Align"};

  // The keys that the system or its window manager keeps for itself. A set lists such a key after one that works.
  const RESERVED={
    mac:["Meta+H","Alt+Meta+H","Meta+M","Alt+Meta+M","Meta+Q","Shift+Meta+Q","Ctrl+Meta+Q","Meta+Tab","Shift+Meta+Tab","Meta+Space","Ctrl+Meta+Space","Alt+Meta+Space",
      "Ctrl+Meta+F","Alt+Meta+Escape","Shift+Meta+Escape","Meta+`","Shift+Meta+`","Shift+Meta+3","Shift+Meta+4","Shift+Meta+5","Alt+Meta+D",
      "Ctrl+Left","Ctrl+Right","Ctrl+Up","Ctrl+Down","F11"],
    linux:[1,2,4,5,6,7,8,10].map(n=>"Alt+F"+n) // GNOME
  };
  // keymap-presets.js (lazy) adds the other sets with definePreset(); until then they act as the default.
  const LAZY_PRESETS={classic:"Waffle Classic",kicad:"KiCad-like",vscode:"VS Code-like",allegro:"Allegro-like",modern:"Modern (Mac)"},ORDER=["altium",...Object.keys(LAZY_PRESETS)];
  const PRESETS={};
  // A set is its own `rows` (as in DEFAULTS; one without a command keeps its key free), the commands `without` any other
  // key, and after giveWay() the keys of its `base`, or without one only those of the commands that modules add.
  function addSet(id,{title,base,rows=[],without=[]}){PRESETS[id]={title:title||presetTitle(id),base,own:table0(rows),without:new Set(without),lists:new Map(),claims:null};}
  addSet("altium",{title:"Altium-style (default)",base:"defaults"});
  addSet("rts",{title:"Altium + RTS camera (WASD, edge scroll)",base:"altium",rows:[["Up","W"],["Left","A"],["Down","S"],["Right","D"]].flatMap(([K,k])=>{
    const pan="camera-pan-"+K.toLowerCase();return [[K,pan,"canvas && !selection && !placing"],[k,pan,"canvas && !placing"],[k,""]];
  })});

  // ---------------------------------------------------------------- state
  const STORE="atrium-keymap-v1";
  let storage=null;try{storage=globalThis.localStorage||null;}catch{}
  // What the user changed, by command: {add, remove} rows, which hold in every set (with `clear`, none of a set's own
  // keys count), or the whole `list` as an older file has it, made in `set`. In that set the command goes on without the
  // keys that the set gained since 0.8.7, and until it is `edited` here all its keys there rank as the user's, as they did.
  // A removed row has `at` when it was removed here, where the gained keys show too; builds from before them keep `at`.
  // With `current`, the contexts of the added rows are as the user has them here; without, see renewed().
  let presetName="altium",user=new Map(),newer=false,compiled=null,bindingRevision=0;
  const listeners=new Set();
  const share=()=>globalThis.WaffleShared(STORE,{storage:()=>storage,changed,text:()=>newer?undefined:JSON.stringify(data()),
    read(text){
      const d=text==null?{}:JSON.parse(text);if(!isMap(d))throw Error("This is not a Waffle key map.");
      newer=d.version>VERSION;applyData(d);
    }});
  let shared=share();
  // Every change the user makes to the key map.
  function commit(change=()=>{}){
    shared.change(()=>{change();bindingRevision++;});
    if(newer)say(Error("These shortcuts were saved by a newer Waffle. Changes made here last until Waffle closes."));
    changed();
  }
  function changed(){compiled=null;for(const fn of [...listeners]){try{fn();}catch(e){globalThis.console?.error?.(e);}}}
  // `bindings` is what 0.8.7 reads: each changed command's whole list in the chosen set, in the words that release knows.
  // `changes` is what this version reads while its copy of the list still matches; otherwise an older version or a
  // person edited `bindings`, and that counts.
  const VERSION=1,CARRYING="(moving || tool == place || tool == paste || dragging)";
  const listed=list=>list.map(x=>({key:x.press||normalize(x.key),...(x.when?{when:x.when.replace(/\bcarrying\b/g,CARRYING)}:{})}));
  // A set's changed keys are written as that release has them, so that its other commands keep theirs beside them. It drops
  // `changes`, and a list without any key of its own reads here as cleared. So when only keys that the set moved to the
  // command are left, or one of those was removed, they are written, and the keys they stand in for are not.
  function asRead(id){
    const set=base(id),old=asBefore(set),rows=rowsOf(id),moved=x=>x.was===""&&took(x,id),kept=list=>old.some(x=>has(list,x));
    const write=now=>rows.flatMap(x=>[...x.was&&(x.key||!now)?[earlier(x)]:[],...x.key&&(x.added||!x.was&&(now||!moved(x)))?[x]:[]]);
    const list=write(false),now=write(true);
    return !kept(now)&&(!list.length||old.length&&!kept(list)||set.some(x=>moved(x)&&!has(rows,x)))?now:list;
  }
  function data(){
    const bindings={},changes={};
    for(const [id,own] of user){
      const whole=own.list&&!own.add,change=changeOf(id),list=bindings[id]=listed(own.list&&(whole&&own.set===presetName||!known(id))?own.list:asRead(id));
      if(!whole||own.set!==presetName)changes[id]={list,...(change&&{add:change.add,remove:change.remove,clear:change.clear}),set:own.set,edited:own.edited,current:own.current};
    }
    return {format:"atrium-keys",version:VERSION,preset:presetName,bindings,...(Object.keys(changes).length?{changes}:{})};
  }
  const isRecord=d=>!!d&&typeof d==="object"&&!Array.isArray(d);
  const isMap=d=>isRecord(d)&&(d.format==null||d.format==="atrium-keys"); // the oldest files have no format
  // A key map from outside, checked before anything changes. (The stored one is read with what it has.)
  function readMap(text){
    let d=text;
    if(typeof text==="string")try{d=JSON.parse(text);}catch{/* silent: probe: refused below */d=null;}
    if(isMap(d)&&d.version>VERSION)throw Error("This key map was saved by a newer Waffle.");
    if(!isMap(d)||!isRecord(d.bindings))throw Error("This is not a Waffle key map.");
    return d;
  }
  // Applies a key map; keys that cannot be read are dropped and reported, and doubtful ones are kept and reported.
  function applyData(d){
    const problems=[],next=new Map(),isSet=id=>Object.hasOwn(PRESETS,id)||Object.hasOwn(LAZY_PRESETS,id),preset=isSet(d.preset)?d.preset:"altium";
    if(d.preset!=null&&preset!==d.preset)problems.push("“"+d.preset+"” is not a key set of this version; "+presetTitle(preset)+" is used.");
    const raw=isRecord(d.bindings)?d.bindings:{};
    for(const id of Object.keys(raw)){
      const rows=raw[id];
      if(!Array.isArray(rows)){problems.push(id+": its keys are not a list.");continue;}
      const read=rows=>rows.flatMap(x=>{
        const k=typeof x==="string"?x:x?.key,when=typeof x==="object"&&x?String(x.when||"").replaceAll(CARRYING,"carrying"):"";
        const {key,problem}=readKey(k,when);
        if(problem)problems.push(id+": "+problem+(key&&" The key is kept."));
        return key?[{key,when,...(x.press?{press:readKey(x.press).key||key}:{}),...(x.at>=0?{at:x.at}:{})}]:[];
      });
      const list=read(rows),change=d.changes?.[id],ours=change&&JSON.stringify(change.list)===JSON.stringify(rows);
      if(ours&&Array.isArray(change.add)&&Array.isArray(change.remove))next.set(id,{list,add:read(change.add),remove:read(change.remove),clear:change.clear===true||undefined,set:isSet(change.set)?change.set:undefined,edited:change.edited===true||undefined,current:change.current===true||undefined});
      // Only an explicit empty list clears the command's binding.
      else if(list.length||!rows.length)next.set(id,{list,set:ours&&isSet(change.set)?change.set:preset});
    }
    // Both retired extension commands used to appear in Keyboard Shortcuts.
    for(const alias of ["calculators.show","calculators.compute"])if(next.has(alias)){
      const own=next.get("calculators")||{list:[],set:preset},bindings=own.add||own.list;
      bindings.push(...without(next.get(alias).list,bindings));
      next.set("calculators",own);next.delete(alias);
    }
    presetName=preset;user=next;bindingRevision++;
    for(const id of next.keys())if(!commands.has(id)&&!/^(?:menu|power):/.test(id))problems.push(id+": no command of this name is loaded. Its keys are kept.");
    if(!PRESETS[presetName])loadPresets();
    return problems;
  }

  const keyText=key=>{try{return normalize(key);}catch{/* silent: probe: build() reports a default key that cannot be read */return key;}};
  const sameKey=(a,b)=>keyText(a.key)===keyText(b.key)&&(a.when||"")===(b.when||"");
  // A set's keys as 0.8.7 had them, for a whole list from there: a key added since is not one its user removed.
  const earlier=x=>({...x,key:x.was,when:x.wasWhen??x.when}),asBefore=list=>list.flatMap(x=>x.was===undefined?[x]:x.was?[earlier(x)]:[]);
  const has=(list,x)=>list.some(y=>sameKey(x,y)),without=(list,gone)=>list.filter(x=>!has(gone,x));
  // Whether a set's own keys for a command are there to compare with: its lazy module may not have loaded yet.
  const known=(id,preset=presetName)=>commands.has(id)&&!!PRESETS[preset];
  // `next` against `from`: the keys added, each with its place when others follow it, and the keys removed.
  function difference(from,next){
    const add=without(next,from),last=next.findLastIndex(x=>!add.includes(x));
    return {add:add.map(x=>next.indexOf(x)<last?{...x,at:next.indexOf(x)}:x),remove:without(from,next).map(x=>({key:keyText(x.key),when:x.when||""}))};
  }
  // A command's changes, or null while a whole list cannot be compared with the set it was made in.
  function changeOf(id){
    const own=user.get(id);
    if(!own||own.current)return own||{add:[],remove:[]};
    // An empty list cleared the command in every set.
    if(!own.add&&!own.list.length)return {add:[],remove:[],clear:true};
    const change=own.add?own:known(id,own.set)?difference(asBefore(base(id,own.set)),own.list):null;
    return change&&{...change,add:change.add.map(renewed(id,own.set))};
  }
  // A key that the user gave a command in an older version has the context that the set's own key had there. Where that key's
  // context has grown since, the user's grows with it. A context that the set did not have is the user's, and stays.
  function renewed(id,set){
    const states=when=>statesOf(contextOf(commands.get(id)?.when,when)),grown=x=>{const now=states(x.when);return states(x.wasWhen).every((v,i)=>!v||now[i]);};
    const rows=(set?[set]:Object.keys(PRESETS)).flatMap(set=>base(id,set)).filter(x=>x.key&&x.wasWhen!==undefined&&grown(x));
    return x=>({...x,when:rows.find(y=>y.wasWhen===x.when)?.when??x.when});
  }
  // Whether the set moved this key to the command since 0.8.7: another command had it there where the row now has it, or it
  // stands in for a key of the command that the set gave away.
  const took=(x,id)=>[...commands.keys()].some(from=>base(from).some(y=>y.was&&(keyText(y.was)===keyText(x.key)?meet([id,x.when],[from,earlier(y).when]):
    from===id&&meet([id,x.when],[id,earlier(y).when])&&!(y.key&&meet([id,x.when],[id,y.when])))));
  const meet=([a,when],[b,other])=>{const x=statesOf(contextOf(commands.get(a)?.when,when)),y=statesOf(contextOf(commands.get(b)?.when,other));return x.some((v,i)=>v&&y[i]);};
  // Ctrl+key that became Mod+key still runs the command as before.
  const sameKeys=(a,b)=>keyText(a).replace("Ctrl+","Mod+")===keyText(b).replace("Ctrl+","Mod+");
  // A command's rows now: the set's own without those removed, and those added. `source` says where each comes from.
  // A removed key that the set has only in other contexts is removed there too.
  // In a map from 0.8.7 (`older`), a key that the user did not touch is the set's new key at once, so two commands that
  // exchanged keys do so for everyone. A key that the set gained is not given to a command changed there, unless
  // it was another command's; and where all the keys it had there were removed (no `at`), not in any set.
  function rowsOf(id){
    const own=user.get(id),change=own&&changeOf(id),older=own?.set===presetName,set=base(id),whose=commands.get(id)?.keysFrom==="user"?"user":"default",mine=own&&older&&!own.edited?"user":whose;
    if(!change)return (own?own.list:set).map(x=>({...x,source:own?"user":whose}));
    const list=older?set.filter(x=>x.was!==""||took(x,id)):set,unseen=change.remove.filter(y=>y.at===undefined);
    const gone=(x,by=change.remove)=>change.clear||by.some(y=>sameKey(x,y)||keyText(x.key)===keyText(y.key)&&!has(list,y));
    const old=asBefore(list),cleared=old.length&&old.every(x=>gone(x,unseen));
    const out=list.flatMap(x=>{
      const same=!x.was||sameKeys(x.was,x.key),lost=!!x.was&&gone(earlier(x),same?change.remove:unseen);
      if(has(change.add,x))return [{...x,was:lost?"":x.was,source:"user",added:true}];
      if(x.was===undefined)return gone(x)?[]:[{...x,source:mine}];
      if(!x.was)return cleared||gone(x)?[]:[{...x,source:"default"}];
      return lost?[]:gone(x)?same&&x.was!==x.key?[{...x,key:x.was,source:mine}]:[]:[{...x,source:same?mine:"default"}];
    });
    for(const x of without(change.add,out).sort((a,b)=>(a.at??99)-(b.at??99)))out.splice(x.at??out.length,0,{...x,source:"user"});
    return out;
  }
  // A command's keys now. This is the one place that leaves out the rows without a key.
  const effective=id=>rowsOf(id).filter(x=>x.key);
  const chords=x=>{try{return expand(parse(x.key),x.anyShift);}catch{/* silent: probe: build() reports a key that cannot be read */return [];}};
  let system=null;
  // Which key of a sequence the system takes: its place, or -1.
  const taken=x=>{
    system??=new Set((RESERVED[mac?"mac":linux?"linux":""]||[]).map(key=>expand(parse(key))[0][0]));
    return (chords(x)[0]||[]).findIndex(chord=>system.has(chord));
  };
  // The keys a set gives a command, before the user's changes, with the rows that only say which key 0.8.7 had here.
  function base(id,preset=presetName){
    const P=PRESETS[preset];
    if(!P)return defaults.get(id)||[];
    let list=P.lists.get(id);
    if(!list){
      list=given(id,P);
      if(list.length>1)list=[...list].sort((a,b)=>(taken(a)>=0)-(taken(b)>=0));
      P.lists.set(id,list);
    }
    return list;
  }
  function given(id,P){
    if(P.base==="defaults")return defaults.get(id)||[];
    const own=P.own.get(id)||[],cmd=commands.get(id),from=P.without.has(id)?[]:P.base?given(id,PRESETS[P.base]):cmd?.builtin?[]:defaults.get(id)||[];
    if(!from.length||cmd?.focus||cmd?.priority||cmd?.keysFrom)return [...own,...from];
    return [...own,...from.flatMap(x=>{
      if(has(own,x))return [];
      // The same twice: with this set's rows as they are, and as 0.8.7 had them. Where the two differ, the second is the mark.
      const {was,wasWhen,...row}=x,now=x.key&&giveWay(row,id,P),old=was!==""&&giveWay(was===undefined?row:earlier(x),id,P,true);
      if(!now&&!old)return [];
      return [{...now||{...row,key:""},order:row.order+1e4,...(!old?{was:""}:now&&sameKey(now,old)?{}:{was:old.key,wasWhen:old.when})}];
    })];
  }
  // What is left of an inherited row beside the set's own rows, or null. An own row takes its key and the sequences that
  // start with it wherever its command can act, also where that is busy now; its command need not act where the two never meet.
  const BUSY=new Set(["placing","interactive","routing","moving","carrying","dragging","tuning","corners","takesBack"]);
  function rested(e){
    if(!e||e.not&&BUSY.has(e.not.name))return null;
    const list=(e.or||e.and||[]).map(rested);
    if(e.or)return list.includes(null)?null:{or:list};
    const kept=list.filter(Boolean);return !e.and?e:kept.length>1?{and:kept}:kept[0]||null;
  }
  const starts=(a,b)=>a.every((chord,i)=>i>=b.length||b[i]===chord);
  function giveWay(x,id,P,before){
    const claims=(P.claims??=[false,true].map(before=>[...P.own].flatMap(([id,list])=>(before?asBefore(list):list).map(r=>{
      const when=contextOf(commands.get(id)?.when,r.when),rest=rested(parseWhen(when));
      return {lead:r.lead,when,seqs:chords(r),rest:rest?whenText(rest):"",left:!rest?"false":rest.not?whenText(rest.not):whenText({not:rest},2)};
    }))))[+!!before];
    const seqs=chords(x);let when=x.when;
    for(const r of claims){
      if(r.lead&&seqs[0]?.length>1||!r.seqs.some(p=>seqs.some(q=>starts(p,q))))continue;
      const here=statesOf(contextOf(commands.get(id)?.when,when)),claimed=statesOf(r.when),rest=statesOf(r.rest);
      if(!here.some((v,i)=>v&&claimed[i]))continue;
      if(here.every((v,i)=>!v||rest[i]))return null;
      when=contextOf(when,r.left);
    }
    return when===x.when?x:{...x,when};
  }
  function definePreset(id,spec){
    addSet(id,spec);
    if(id===presetName){bindingRevision++;changed();}
  }
  // A module's command came or went: its keys, and with a row of its own in a set, those of the others there.
  function renew(id){for(const P of Object.values(PRESETS))if(P.own.has(id)){P.lists.clear();P.claims=null;}else P.lists.delete(id);}
  let presetsLoading=null;
  const host=()=>globalThis.WaffleNavHost; // none until the editor has started
  const say=e=>host()?.info(e.message);
  function loadPresets(){
    const L=globalThis.WaffleLazy;
    if(!L?.need){if(globalThis.document&&!presetsLoading)globalThis.setTimeout?.(()=>{if(!PRESETS[presetName])loadPresets();},0);return null;}
    if(presetsLoading)return presetsLoading;
    return presetsLoading=L.need("WaffleKeymapPresets").then(()=>{
      if(!PRESETS[presetName])throw Error("Couldn't load the selected keyboard preset.");
      changed();return true;
    }).catch(e=>{presetsLoading=null;say(e);return false;});
  }
  const pendingPreset=()=>PRESETS[presetName]?null:loadPresets();
  const presetTitle=id=>PRESETS[id]?.title||LAZY_PRESETS[id]||id;
  // A contextual command can run before the set's keys while its tool owns the key. User bindings still win.
  const rank=r=>r.source==="user"?0:r.command.priority?1:2;

  // ---------------------------------------------------------------- compile
  const TRUE=()=>true;
  function expand(spec,anyShift){
    const variants=spec.some(c=>c.mod)?(mac?[META,CTRL]:[CTRL,META]):[0],out=[];
    for(const v of variants){
      const seq=spec.map(c=>c.key*16+(c.mods|(c.mod?v:0)));out.push(seq);
      if(anyShift&&seq.length===1)out.push([seq[0]^SHIFT]);
    }
    return out;
  }
  function node(chord,depth,path){return {chord,depth,path,kids:[],children:null,bindings:[],any:[],desc:[]};}
  // "Space cycles corner style" (Preferences › Routing): while a board is routed, turning the corner and cycling its mode
  // exchange Space and Shift+Space, where the map has those two on the two keys. `row` is the row as the user edits it.
  const CORNERS="routing.spaceCyclesCorner",CORNER_KEYS=["Space","Shift+Space"],ON_ROUTE="pcb && routing";
  function cornersExchange(t){
    const s=stateOf({kind:"pcb",tool:"route",canvas:true,suggestion:false,suggestTab:false});
    return !!globalThis.WafflePref?.get(CORNERS,false)&&String(CORNER_KEYS.map(key=>resolve(key,s,t)).sort())==="route-bend,route-mode";
  }
  function exchanged(id,x){
    const at=/^route-(bend|mode)$/.test(id)?CORNER_KEYS.indexOf(keyText(x.key)):-1,when=contextOf(ON_ROUTE,x.when);
    if(at<0)return [x];
    return [{...x,row:x,when:contextOf(x.when,"!("+ON_ROUTE+")")},{...x,row:x,key:CORNER_KEYS[1-at],when:String(statesOf(when))===String(statesOf(ON_ROUTE))?ON_ROUTE:when}];
  }
  globalThis.addEventListener?.("load",()=>globalThis.WaffleLazy?.need?.("WafflePrefs").then(P=>P.on(CORNERS,()=>{bindingRevision++;changed();}),say),{once:true});
  function record(cmd,x,i,uid){
    const spec=parse(x.key),cw=cmd.whenTest,bw=compileWhen(x.when),test=cw&&bw?(s,c)=>cw(s,c)&&bw(s,c):cw||bw||TRUE;
    return {uid,command:cmd,id:cmd.id,key:spec.map(chordText).join(" "),when:x.when||"",row:x.row||x,label:x.label,anyShift:!!x.anyShift,
      source:x.source,lead:!!x.lead,order:x.source==="user"&&cmd.keysFrom!=="user"?i:x.order??i,index:i,seqs:expand(spec,x.anyShift),test,repeatable:cmd.repeatable,bits:null};
  }
  function build(exchange){
    const all=[],errors=[],byCommand=new Map(),byAction=new Map();
    for(const cmd of commands.values()){
      const out=[];byCommand.set(cmd.id,out);
      (exchange?effective(cmd.id).flatMap(x=>exchanged(cmd.id,x)):effective(cmd.id)).forEach((x,i)=>{
        let rec;
        try{rec=record(cmd,x,i,all.length);}catch(e){errors.push(cmd.id+": "+e.message);return;}
        all.push(rec);out.push(rec);
        if(!byAction.has(cmd.action))byAction.set(cmd.action,[]);
        byAction.get(cmd.action).push(rec);
      });
    }
    const sorted=[...all].sort((a,b)=>rank(a)-rank(b)||a.order-b.order||a.command.order-b.command.order);
    const root=node(-1,0,[]);root.children=new Map();
    for(const rec of sorted)for(const seq of rec.seqs){
      let at=root;
      for(let d=0;d<seq.length;d++){
        if(!at.children){at.children=new Map();}
        let child=at.children.get(seq[d]);
        if(!child){child=node(seq[d],d+1,seq.slice(0,d+1));at.children.set(seq[d],child);at.kids.push(child);}
        at=child;
        if(!child.any.includes(rec))child.any.push(rec);
        if(d<seq.length-1){if(!child.desc.includes(rec))child.desc.push(rec);}
        else if(!child.bindings.includes(rec))child.bindings.push(rec);
      }
    }
    return {root:root.children,rootNode:root,all,byCommand,byAction,errors,bindingRevision};
  }
  function table(){
    if(!compiled){compiled=build();if(cornersExchange(compiled))compiled=build(true);}
    return compiled;
  }

  // ---------------------------------------------------------------- runtime helpers (no allocation)
  // The first of a key's commands that runs now. One key turns when tapped and pans when held (editor.js holdPan), so Rotate
  // is found before Pan, whichever of the two the user set.
  const TURNS=/^rotate(?:-c?cw)?$/;
  function firstPass(list,s,c,accept){
    let pan=null;
    for(let i=0;i<list.length;i++){
      const r=list[i];
      if(pan&&!TURNS.test(r.id)||accept&&!accept(r)||!r.test(s,c))continue;
      if(r.id!=="pan-hold")return r;
      pan=r;
    }
    return pan;
  }
  const anyPass=(list,s,c,accept)=>firstPass(list,s,c,accept)!==null;
  const live=(n,s,c,accept)=>anyPass(n.any,s,c,accept);
  const isPrefix=(n,s,c,accept)=>n.children!==null&&anyPass(n.desc,s,c,accept);
  function chordName(chord,spellComma){return joinKeys(chordKeys({key:chord>>4,mods:chord&15,mod:false},false,spellComma),false);}
  function prefixName(n){
    const plain=n.path.map(ch=>(ch&15)?chordName(ch):names[ch>>4]).join(" ");
    return PREFIX_NAMES[plain]||n.path.map(chord=>chordName(chord,n.path.length>1)).join(", ");
  }
  function labelOf(rec,kind){return rec.label||rec.command.short||rec.command.titles?.[kind]||rec.command.title;}
  function hintText(n,s,c,accept){
    const parts=[];
    for(const k of n.kids){
      if(isPrefix(k,s,c,accept))parts.push(chordName(k.chord)+" "+prefixName(k)+"…");
      else{const rec=firstPass(k.bindings,s,c,accept);if(rec)parts.push(chordName(k.chord)+" "+labelOf(rec,s.kind));}
    }
    return prefixName(n)+" · "+parts.join("   ");
  }

  // ---------------------------------------------------------------- analysis
  // The key state for what the editor knows: `count` objects or a `field` selected, objects `held` by the pointer, a drag
  // that has moved something (`dragging`, also a segment) or needs no button (`sticky`), anything else that the canvas is
  // `busy` with (a mode such as Lasso, a selection box), and, read when asked, whether
  // something turns (`rotatable`) and whether all that is selected is locked (`allLocked`). What the tool in hand takes itself
  // (editor.js toolCommand): turns (`rotatable`), `corners`, a point or a corner to take back (`takesBack`), `canProperties`.
  function stateOf(f){
    const {kind,tool="select",count=0}=f,held=!!f.held||tool==="sch-place",interactive=tool!=="select"&&tool!=="pan";
    return {kind,tool,documentId:f.documentId??"d",canvas:!!f.canvas,interactive,busy:interactive||held||!!f.dragging||!!f.busy,selected:count>0||!!f.field,selectionCount:count,
      carrying:held,dragging:!!f.dragging,sticky:!!f.sticky,tuning:!!f.tuning,busRouting:!!f.bus,view3d:!!f.view3d,cursorAt:!!f.cursorAt,get rotatable(){return !!f.rotatable;},get corners(){return !!f.corners;},get takesBack(){return !!f.takesBack;},get allLocked(){return !!f.allLocked;},
      get canProperties(){return !!f.canProperties||(kind==="pcb"?tool==="route"||tool==="route-diffpair"||tool==="via":tool==="label"||held&&(tool==="place"||tool==="sch-place"));},
      suggestion:f.suggestion,suggestTab:f.suggestTab};
  }
  // Every kind of state that the editor can be in. A binding's context is the set of states it accepts;
  // two bindings overlap when those sets intersect.
  const VIEWING="select pan",EDITING=VIEWING+" place paste move-object route label measure ";
  const TOOLS={pcb:EDITING+"via route-diffpair length-tune pcb-draw",schematic:EDITING+"junction sch-place",drawing:VIEWING,panel:VIEWING};
  let samples=null;
  const texts=new Map();
  function contexts(){
    if(samples)return samples;samples=[];
    for(const [kind,tools] of Object.entries(TOOLS))for(const tool of tools.split(" ")){
      const board=kind==="pcb",idle=tool==="select",text=!board&&tool==="label",some=[{}],on=[];
      if(/^(place|paste|move-object)$/.test(tool))some.push({held:true});
      if(!board&&tool==="move-object")some.push({held:true,sticky:true},{held:true,sticky:true,dragging:true});
      if(idle&&(board||kind==="schematic"))on.push({held:true},{held:true,dragging:true},{held:true,sticky:true},{held:true,sticky:true,dragging:true},{dragging:true});
      if(idle&&board){some.push({view3d:true});on.push({view3d:true,held:true},{view3d:true,held:true,dragging:true},{allLocked:true},{view3d:true,allLocked:true});}
      if(idle&&kind==="schematic")some.push({field:true});
      if(tool==="length-tune")some.push({tuning:true});
      if(board&&tool.startsWith("route"))some.push({suggestion:true},{suggestion:true,suggestTab:true});
      if(board&&tool==="route")some.push({bus:true});
      if(tool==="pcb-draw")some.splice(0,1,...[{},{corners:true},{takesBack:true}].map(f=>({...f,canProperties:true})));
      if(tool==="pan")some.push({busy:true});
      if(idle)some.push({busy:true},{busy:true,takesBack:true});
      for(const count of [0,1,2])for(const canvas of [false,true])for(const cursorAt of [false,true])for(const rotatable of [false,true])for(const f of count?[...some,...on]:some){
        const s=stateOf({suggestion:false,suggestTab:false,...f,kind,tool,count,canvas,cursorAt,rotatable});
        if(!rotatable||s.carrying||idle&&s.selected||text||tool==="pcb-draw"&&!s.corners)samples.push(Object.assign(s,{__assume:true}));
      }
    }
    return samples;
  }
  // Which of those states a context holds in.
  function statesOf(when){
    if(!texts.has(when)){
      let test;try{test=compileWhen(when)||TRUE;}catch{/* silent: probe: build() reports a context that cannot be read */test=()=>false;}
      texts.set(when,contexts().map(s=>test(s,s.canvas)));
    }
    return texts.get(when);
  }
  function bits(rec){
    if(rec.bits)return rec.bits;
    const ctx=contexts(),out=new Uint8Array(ctx.length),focus=rec.command.focus;
    for(let i=0;i<ctx.length;i++)out[i]=rec.test(focus?{...ctx[i],focus,canvas:false}:ctx[i],!focus&&ctx[i].canvas)?1:0;
    return rec.bits=out;
  }
  function overlap(a,b){const x=bits(a),y=bits(b);for(let i=0;i<x.length;i++)if(x[i]&&y[i])return true;return false;}
  function kinds(rec){
    const x=bits(rec),ctx=contexts();let pcb=false,sch=false;
    for(let i=0;i<x.length;i++)if(x[i]){if(ctx[i].kind==="pcb")pcb=true;else if(ctx[i].kind==="schematic")sch=true;}
    return {pcb,schematic:sch};
  }
  const brief=rec=>({command:rec.id,title:rec.command.title,key:rec.key,when:rec.when,source:rec.source});
  // Same keys with overlapping contexts are conflicts; a sequence prefix that hides a
  // shorter binding is a shadow warning. A focused list's keys meet only that list's keys.
  const apart=(a,b)=>a.command.focus!==b.command.focus;
  // Pan and Rotate on one key both work (firstPass): that is no conflict.
  const tapped=(a,b)=>a.id==="pan-hold"&&TURNS.test(b.id);
  const clash=(a,b)=>a.id!==b.id&&!apart(a,b)&&!tapped(a,b)&&!tapped(b,a)&&(a.source==="user"||b.source==="user"||a.command.priority===b.command.priority)&&overlap(a,b);
  const hides=(a,b)=>!b.lead&&!apart(a,b)&&overlap(a,b); // sequence `a` starts with the key of `b`
  function conflicts(){
    const t=table(),out=[],seen=new Set();
    function walk(n){
      if(n.bindings.length>1)for(let i=0;i<n.bindings.length;i++)for(let j=i+1;j<n.bindings.length;j++){
        const a=n.bindings[i],b=n.bindings[j],tag="c"+Math.min(a.uid,b.uid)+"/"+Math.max(a.uid,b.uid);
        if(seen.has(tag)||!clash(a,b))continue;seen.add(tag);
        out.push({type:"conflict",key:a.key,a:brief(a),b:brief(b),message:display(a.key,true)+" runs "+a.command.title+" and "+b.command.title+" in the same context."});
      }
      if(n.bindings.length&&n.desc.length)for(const a of n.bindings)for(const b of n.desc){
        const tag="s"+a.uid+"/"+b.uid;
        if(seen.has(tag)||!hides(b,a))continue;seen.add(tag);
        out.push({type:"shadow",key:a.key,a:brief(a),b:brief(b),message:display(a.key,true)+" ("+a.command.title+") is hidden by the sequence "+display(b.key,true)+" ("+b.command.title+")."});
      }
      for(const k of n.kids)walk(k);
    }
    walk(t.rootNode);return out;
  }
  // The one check of a key that the user, a macro or an extension gives command `id`, before or after it has it. `key` is
  // "" for one that cannot be used, `clashes` the commands whose keys it meets, and `problems` says all of it in words.
  function checkKey(text,when="",id=""){
    const {key,problem}=readKey(text,when),problems=problem?[problem]:[];
    if(!key)return {key,clashes:[],problems};
    const t=table(),mine=t.byCommand.get(id)?.find(r=>r.key===key&&r.when===when)||record(commands.get(id)||{id,focus:"",priority:false},{key,when,source:"user"},0,-1);
    const same=[],longer=[],shorter=[];
    for(const r of t.all)if(r!==mine&&mine.seqs.some(p=>r.seqs.some(q=>starts(p,q)))){
      const more=r.seqs[0].length-mine.seqs[0].length;
      if(more?more>0?hides(r,mine):hides(mine,r):clash(mine,r))(more?more>0?longer:shorter:same).push(r);
    }
    const title=r=>r.command.title.replace(/…$/,""),row=r=>display(r.key,true)+" ("+title(r)+")";
    const name=display(key,true),at=taken(mine),titles=[...new Set(same.map(title))],more=titles.length-1;
    if(at>=0)problems.push((mac?"macOS":"The Linux desktop")+" keeps "+displayParts(key,true)[at]+" for itself.");
    if(titles.length)problems.push(name+" also runs "+titles[0]+(more?" and "+more+" other command"+(more>1?"s":""):"")+".");
    if(longer.length)problems.push(name+" is hidden by "+(longer.length>1?longer.length+" sequences, such as ":"the sequence ")+row(longer[0])+".");
    if(shorter.length)problems.push(name+" hides "+row(shorter[0])+(shorter.length>1?" and "+(shorter.length-1)+" more":"")+".");
    return {key,clashes:[...same,...longer,...shorter].map(brief),problems};
  }

  // ---------------------------------------------------------------- queries
  // A menu action may be implemented by a command with its own (namespaced) id. facts: what differs from an idle
  // editor with a selection (stateOf), for a key that is bound only then.
  function hintKey(action,kind="schematic",facts){
    // A rotate key is named beside something to rotate.
    return keyIn(action,stateOf({kind:TOOLS[kind]?kind:"schematic",count:2,canvas:true,suggestion:false,suggestTab:false,view3d:kind==="pcb"&&!!host()?.in3D?.(),rotatable:action.startsWith("rotate-"),...facts}));
  }
  // The key that runs an action in state `s`, or "".
  function keyIn(action,s){
    // Avoid showing another preset's binding while a saved preset is loading.
    if(!PRESETS[presetName])return "";
    const t=table();
    for(const rec of [...t.byCommand.get(action)||[],...(t.byAction.get(action)||[]).filter(r=>r.id!==action)]){
      const focus=rec.command.focus;
      if(focus){
        const fs={...s,focus,canvas:false};
        if(rec.seqs[0].length===1&&focusPass(t.root.get(rec.seqs[0][0]),fs)===rec)return rec.key;
        continue;
      }
      if(!rec.test(s,true))continue;
      for(const seq of rec.seqs){
        const n=sequenceNode(t,seq,s,true);
        if(n&&(isPrefix(n,s,true)?leadOf(n,s,true):firstPass(n.bindings,s,true))?.id===rec.id){
          return seq===rec.seqs[0]?rec.key:seq.map(chord=>chordText({key:chord>>4,mods:chord&15})).join(" ");
        }
      }
    }
    return "";
  }
  // The key of a command that a sentence names: the one that works now, else at rest or with the `facts` given, else in
  // the first state of such a document where the command has one. With an object in hand there is no such later state: the
  // key would do something else to it.
  function sentenceKey(id,kind=host()?.doc?.()?.kind,facts){
    const h=facts?null:host(),now=h?.keyState&&h.doc()?.kind===kind?h.keyState({target:h.canvas()}):null;
    return now&&keyIn(id,now)||hintKey(id,kind,facts)||(!now?.carrying&&!now?.dragging&&table().byCommand.get(id)?.length?contexts().filter(s=>s.kind===kind&&s.canvas).reduce((key,s)=>key||keyIn(id,s),""):"");
  }
  // A sentence names a command, not its key: "Click to start routing.[ {route-bend} changes the corner direction.]".
  // What stands in brackets goes when a command in it has no key ("[press {drc}|run a check]": then the second part stays);
  // outside them such a command is named by its title. `keys` are fixed keys by name, "" for none, or a list to choose from.
  // Only the ids of commands and those names count (in brackets also a command whose module has not loaded, which has no
  // key); any other text stays as it is. A template is translated before it is filled in. Returns the texts, and the keys
  // as {key}.
  const SLOT=/\{([\w:.-]+)\}/g;
  function parts(text,{kind,facts,keys={}}={}){
    if(!text?.includes?.("{"))return [text];
    text=globalThis.WaffleI18n?.text(text)??text;
    const found=new Map(),named=id=>Object.hasOwn(keys,id)||commands.has(id),ids=s=>[...s.matchAll(SLOT)].map(m=>m[1]).filter(id=>named(id)||/[-:]/.test(id));
    const list=id=>{if(!found.has(id))found.set(id,[].concat(Object.hasOwn(keys,id)?keys[id]:sentenceKey(id,kind,facts)).filter(Boolean));return found.get(id);};
    text=text.replace(/\[([^[\]]*)\]/g,(whole,body)=>{
      if(!ids(body).length)return whole;
      const [say,or=""]=body.split("|");return ids(say).every(id=>list(id).length)?say:or;
    });
    const out=[];let from=0;
    for(const m of text.matchAll(SLOT))if(named(m[1])){
      const is=list(m[1]);
      out.push(text.slice(from,m.index),...is.length?is.flatMap((key,i)=>i?[" / ",{key}]:[{key}]):[commands.get(m[1])?.title]);
      from=m.index+m[0].length;
    }
    return [...out,text.slice(from)].filter(Boolean);
  }
  // The same as one text, with the keys in words when it is to be `spoken`.
  const phrase=(text,options)=>typeof text==="string"&&text.includes("{")?parts(text,options).map(x=>x.key?display(x.key,options?.spoken):x).join(""):text;
  // Parameterized menu entries and menu-only commands can have their own bindings.
  function menuHintKey(button,kind){
    const {action,powerNet}=button.dataset;
    if(powerNet!=null)return hintKey("power:"+powerNet,kind);
    const id="menu:"+action;
    return hintKey(action,kind)||(commands.has(id)?hintKey(id,kind):"");
  }
  function applyMenuHints(root,kind){
    const scopes=root==null?[globalThis.document]:Array.isArray(root)?root:[root];
    for(const scope of scopes)for(const n of scope?.querySelectorAll?.("[data-action],.ext-menuitem[data-command]")||[]){
      const menu=n.closest?.(".menu-items");
      const key=n.dataset.command?hintKey(n.dataset.command,kind):menu?menuHintKey(n,kind):hintKey(n.dataset.action,kind);
      if(key){
        const visual=display(key),spoken=display(key,true);
        if(n.dataset.hint!==visual)n.dataset.hint=visual;
        if(n.getAttribute("aria-description")!==spoken)n.setAttribute("aria-description",spoken);
      }else if(n.dataset.hint){delete n.dataset.hint;n.removeAttribute("aria-description");}
      if(!menu)continue;
      const badge=n.querySelector(":scope > .ui-shortcut");
      if(!key)badge?.remove();
      else if(badge?.dataset.binding!==key || badge.dataset.visual!==n.dataset.hint){
        const node=globalThis.WaffleShortcut.render(key,{variant:"inline",node:badge??undefined});
        node.dataset.binding=key;node.dataset.visual=n.dataset.hint;node.setAttribute("aria-hidden","true");
        if(!badge)n.append(node);
      }
      if(mac)globalThis.WaffleHost?.macShortcutIntent?.();
    }
  }
  function sequenceNode(t,seq,s,c){
    let map=t.root,n=null;
    for(let i=0;i<seq.length;i++){
      n=map.get(seq[i]);if(!n)return null;
      if(i<seq.length-1){if(!isPrefix(n,s,c))return null;map=n.children;}
    }
    return n;
  }
  // Resolve key text using this platform's primary modifier for Mod.
  function resolve(text,state,t=table()){
    const s={documentId:"d",...state},c=!!s.canvas,n=sequenceNode(t,expand(parse(text),false)[0],s,c);
    if(!n)return null;
    if(isPrefix(n,s,c))return "prefix";
    return firstPass(n.bindings,s,c)?.id||null;
  }
  // Whether the key also holds Pan where nothing turns. The editor then waits to see which of the two is meant.
  function pansToo(e,state){
    const s=Object.create(state,{rotatable:{value:false}});
    return !!nodeFor(table().root,e,s,s.canvas)?.bindings.some(r=>r.id==="pan-hold"&&r.test(s,s.canvas));
  }
  // A focused list's binding for one keydown, or null. `state` names the list (`focus`) and the
  // editor kind; only that list's single keys count, so editor sequences on the same key wait.
  function focusPass(n,state){
    if(!n)return null;
    for(let i=0;i<n.bindings.length;i++){const r=n.bindings[i];if(r.command.focus===state.focus&&r.test(state,false))return r;}
    return null;
  }
  function focusBinding(e,state){
    if(!state?.focus||e.defaultPrevented||e.isComposing||e.key==="Process")return null;
    return focusPass(nodeFor(table().root,e,state,false,r=>r.command.focus===state.focus),state);
  }
  // A lead binding shares its key with a prefix (Modern: ⌘K opens the palette); editor-keys.js runs it.
  function leadOf(n,s,c,accept){for(const r of n?.bindings||[])if(r.lead&&(!accept||accept(r))&&r.test(s,c))return r;return null;}
  function byCategory(a,b){
    const ca=CATEGORIES.indexOf(a.category),cb=CATEGORIES.indexOf(b.category);
    return (ca<0?99:ca)-(cb<0?99:cb)||a.order-b.order;
  }

  // ---------------------------------------------------------------- mutation API
  function bindingsFor(id){
    return effective(id).map(x=>({key:normalize(x.key),when:x.when||"",source:x.source}));
  }
  // Only what differs from the keys shown is a change. A key added after it was removed is in both lists: it works, and
  // removing it again leaves the first removal standing.
  function setBindings(id,list){commit(()=>setKeys(id,list));}
  function setKeys(id,list){
    if(list==null)user.delete(id);
    else{
      const now=current(id),given=list.map(x=>{const press=x.press&&normalize(x.press),key=normalize(typeof x==="string"?x:x.key);return {key,when:String(x.when||""),...(press&&press!==key?{press}:{})};});
      const next=given.filter((x,i)=>given.findIndex(y=>sameKey(x,y))===i);
      for(const x of without(next,now)){const problem=whenProblem(x.when);if(problem)throw Error(problem);}
      const own=known(id)&&changeOf(id);
      if(own){
        const {add,remove}=difference(now,next),from=user.get(id)?.set,older=from&&(!PRESETS[from]||base(id,from).some(x=>x.was!==undefined));
        const change={list:next,add:[...without(own.add,remove),...add],remove:own.remove,clear:own.clear,current:true,...(older&&{set:from,edited:true})};
        user.set(id,change);
        // What the set would still give the command is removed: first a row's key, and then the one it had in 0.8.7.
        for(let more;(more=without(effective(id),next)).length;)change.remove=[...change.remove,...more.map(x=>({key:keyText(x.key),when:x.when||"",at:0}))];
        if(!change.add.length&&!change.remove.length&&!change.clear&&!older)user.delete(id);
      }else user.set(id,{list:next,set:presetName});
    }
  }
  const current=id=>effective(id).map(x=>({key:x.key,when:x.when||"",press:x.press}));
  // `press`: the same keys as 0.8.7 reads them (chordFromEvent), where that differs.
  function addBinding(id,key,when,press){commit(()=>setKeys(id,[...current(id),{key,when:when??"",press}]));}
  // `row` is one of the command's bindings, {key, when}. False, and nothing changes, when it has none like it now: another
  // window may have taken it away. (Made again on that window's map, a new key is added all the same.)
  function editBinding(id,row,edit){
    let found;
    commit(()=>{const list=current(id),i=list.findIndex(x=>sameKey(x,row));found??=i>=0;if(found){edit(list,i<0?list.length:i,list[i]);setKeys(id,list);}});
    return found;
  }
  function replaceBinding(id,row,key,when,press){return editBinding(id,row,(list,i)=>{list[i]={key,when:when??row.when,press};});}
  function removeBinding(id,row){return editBinding(id,row,(list,i)=>list.splice(i,1));}
  function setWhen(id,row,when){return editBinding(id,row,(list,i,own)=>{if(own)own.when=String(when||"");});}
  // `keysFrom` says whose keys the command brings, where they are not Waffle's own: those of the "user" (a macro's shortcut)
  // win over a set's, as any key the user set, and those of an "extension" stay beside a set's, listed as a clash.
  // `owner` names the extension or macros it comes from: they cannot take a command that is not theirs. A key that cannot
  // be read is left out. `problems` says what is wrong with the command's context and its keys, as they are when it is asked.
  function registerCommand(spec){
    if(!spec||typeof spec.id!=="string"||!spec.id)throw Error("A command needs an id.");
    const prior=commands.get(spec.id);
    if(prior?.builtin)throw Error("Command "+spec.id+" is built in.");
    if(prior&&spec.owner&&prior.owner!==spec.owner)throw Error("Command "+spec.id+" belongs to "+(prior.owner||"Waffle")+".");
    const cmd=addCommand({...spec,category:spec.category||"Extensions"},false),lost=[];
    const keys=spec.defaultKeys==null?[]:Array.isArray(spec.defaultKeys)?spec.defaultKeys:[spec.defaultKeys];
    const list=keys.flatMap((k,i)=>{const row={key:k.key??k,when:k.when||"",order:1e5+i},{key,problem}=readKey(row.key,row.when);if(key)return [row];lost.push(problem);return [];});
    defaults.set(spec.id,list);renew(spec.id);
    changed();
    return {
      get problems(){return [whenProblem(spec.when),...lost,...(commands.get(spec.id)===cmd?effective(spec.id).flatMap(x=>checkKey(x.key,x.when,spec.id).problems):[])].filter(Boolean);},
      dispose(){if(commands.get(spec.id)===cmd)unregisterCommand(spec.id);}
    };
  }
  function unregisterCommand(id){const c=commands.get(id);if(!c||c.builtin)return false;commands.delete(id);needing=null;defaults.delete(id);renew(id);changed();return true;}
  // Run a resolved binding: extension commands run themselves; editor commands go through
  // the editor's action switch.
  function invoke(rec,run){const c=rec.command;if(c.run)c.run(c.param);else run(c.action,c.param);}

  // Load the shortcut recorder on first use.
  let openDialog=null;
  const editorInternals={presetName:()=>presetName,presetTitle,userCount:()=>user.size,setOpen:d=>{openDialog=d;}};
  function open(ctx={}){
    if(openDialog){openDialog.querySelector("input[type=search]")?.focus();return openDialog;}
    const E=globalThis.WaffleKeymapEditor;
    if(E)return E.open(api,editorInternals,ctx);
    globalThis.WaffleLazy?.need?.("WaffleKeymapEditor").then(M=>{if(!openDialog)M.open(api,editorInternals,ctx);},say);
    return null;
  }

  shared.sync();

  // The native host reads the same command projection once its editor page is loaded.
  function documentFitRegistration(){
    return {action:fitDocument.action,title:fitDocument.title,key:fitDocument.nativeKey};
  }
  function documentFitEntry(){
    return [fitDocument.title,fitDocument.action];
  }

  const api={
    CTRL,SHIFT,ALT,META,MODS,MODIFIER,SPACE,ESCAPE,ENTER,
    REACH,eventKey,eventMask,nodeFor,impliesShift:k=>k>=0&&shifted[k],table,isPrefix,live,anyPass,firstPass,hintText,invoke,
    needs,refusal,wholeProject,handsOver,
    parse,normalize,display,displayParts,displayKeys,label,chordFromEvent,compileWhen,whenProblem,checkKey,contextOf,describeWhen,
    commands:()=>[...commands.values()].sort(byCategory),command:id=>commands.get(id)||null,edits(action){for(const c of commands.values())if(c.edits&&c.action===action)return c.edits;return "";},categories:()=>CATEGORIES.slice(),
    documentFitRegistration,documentFitEntry,documentFitBinding,
    registerCommand,unregisterCommand,
    bindingsFor,setBindings,addBinding,replaceBinding,removeBinding,setWhen,resetCommand:id=>setBindings(id,null),
    resetAll(){commit(()=>{user=new Map();});},
    presets:()=>ORDER.filter(id=>PRESETS[id]||LAZY_PRESETS[id]).concat(Object.keys(PRESETS).filter(id=>!ORDER.includes(id))).map(id=>({id,title:presetTitle(id)})),preset:()=>presetName,
    setPreset(name){if(!Object.hasOwn(PRESETS,name)&&!Object.hasOwn(LAZY_PRESETS,name))throw Error("Unknown preset "+name+".");commit(()=>{presetName=name;});if(!PRESETS[name])loadPresets()?.then(ok=>{if(ok)commit();});},
    definePreset,pendingPreset,leadOf,stateOf,contexts,RESERVED,
    sharedGroups:G,arrows,NUDGE,
    isModified:id=>user.has(id),
    unregisteredBindings:()=>[...user.keys()].filter(id=>{const own=user.get(id);return !commands.has(id)&&(own.add||own.list).length;}),
    exportJSON:()=>JSON.stringify(data(),null,2),
    readMap,importJSON(text){const map=readMap(text);let problems;commit(()=>{problems=applyData(map);});return problems;},
    // The same for a file that the user chose: it asks before custom shortcuts are replaced. Null when they are kept.
    async importAsked(text){
      const map=readMap(text);
      if(user.size&&!await WaffleShell.confirm("Your custom shortcuts and the key preset are replaced with the ones in this file.",{title:"Import key bindings?",scope:"app",confirmLabel:"Import",danger:true}))return null;
      return api.importJSON(map);
    },
    conflicts,kinds,hintKey,phrase,parts,menuHintKey,applyMenuHints,resolve,pansToo,focusBinding,
    onChange(fn){listeners.add(fn);return ()=>listeners.delete(fn);},
    // Goes up when the keys change, not when a command comes or goes.
    get revision(){return bindingRevision;},
    // Drops what was compiled, such as sequence hints in another language. Tests: choose the platform ("mac" or true,
    // "linux") and a storage object.
    setPlatform(name){
      if(name!==undefined){const was=mac;mac=name===true||name==="mac";if(mac!==was)bindingRevision++;linux=name==="linux";system=null;for(const P of Object.values(PRESETS))P.lists.clear();}
      compiled=null;markPlatform();
    },
    useStorage(s){storage=s;applyData({});newer=false;shared=share();shared.sync();changed();},
    get mac(){return mac;},
    open
  };
  return api;
})();
