"use strict";
// Lazy key-map presets (lazy.js loads this when one is chosen or was saved): Waffle Classic keeps the
// defaults from before the Altium chord pass whole (R rotates, + / − zoom, Ctrl+D layer controls,
// no E, A, C or U prefixes, literal Ctrl chords); KiCad-like builds on it. VS Code-like builds on the default.
globalThis.WaffleKeymapPresets = (() => {
  const K=globalThis.WaffleKeymap;
  const G=K.sharedGroups;
  // Commands only the KiCad-like, Allegro-like and Modern (Mac) presets bind, registered here so the eager keymap.js stays small:
  // Save As, Properties (altium-keys.js, also a double-click), Done / Cancel (command-bar.js), document tabs 1…9 (vscode-keys.js; ⌘9 = last tab).
  const NEW_COMMANDS=[["save-as","Save as…","File","","views"],["board-properties","Properties of the selected object","Edit","Properties"],["escape-done","Done (end the current command)","Edit","Done"],["escape-cancel","Cancel the current command","Edit","Cancel"],
    ...[1,2,3,4,5,6,7,8,9].map(n=>["doc-tab-"+n,n<9?"Go to document tab "+n:"Go to the last document tab","Window",n<9?"Tab "+n:"Last tab","views"])];
  for(const [id,title,category,short,reach] of NEW_COMMANDS)if(!K.command(id))K.registerCommand({id,title,category,reach,...(short?{short}:{})});
  {
    const L=globalThis.WaffleLazy;
    L?.register?.("WaffleVSKeys",{scripts:["packages/onboarding-compat/vscode-keys.js"],css:["packages/onboarding-compat/vscode-keys.css"],deps:["WaffleUIKit"]},[1,2,3,4,5,6,7,8,9].map(n=>"doc-tab-"+n));
  }
  // Rows as table0 (keymap.js) reads them, in hint order; a set built on another needs only those that differ (addSet). `was`
  // marks a row that is new since 0.8.7, and [key, ""] keeps a key free. Mod+arrows are also Ctrl+arrows on macOS, where those switch Spaces.
  const NEW={was:""},NUDGE="(canvas || view3d) && selection";
  const TUNING_PAIRS=[["1","length-amplitude-down","tuning"],["2","length-amplitude-up","tuning"],[",","length-miter-down","tuning"],[".","length-miter-up","tuning"]];
  const arrows=rows=>["Left","Right","Up","Down"].flatMap(A=>rows(A,A.toLowerCase()));
  const CLASSIC=[
    ...G.place,
    ["Ctrl+Shift+M","measure-primitives","pcb"],["D S E","board-edit-vertices","pcb"],
    ...G.sheet,
    ...G.mirror,["Mod+F","find-text","schematic"],["Mod+H","find-replace"],["Mod+Alt+F","find-replace","",NEW],["Mod+R","rubber-stamp"],["D R","rules",null,"Design rules"],
    ...G.tune,...G.tools,
    ["Ctrl+M","measure"],["Ctrl+W","route","!routing"],["Ctrl+W","keep-routing","routing"],
    ["Mod+D","layer-controls","pcb"],["Mod+L","view-config","pcb"],
    ...G.fit,K.documentFitBinding,
    ["Ctrl+Shift+G","grid","schematic"],["Mod+G","grid-custom"],
    ["Ctrl+Shift+L","align-left","selection"],["Ctrl+Shift+R","align-right","selection"],["Ctrl+Shift+T","align-top","selection"],
    ["Ctrl+Shift+B","align-bottom","selection"],["Ctrl+Shift+H","distribute-h","selection"],["Ctrl+Shift+V","distribute-v","selection"],
    ["Ctrl+Shift+D","align-grid","selection"],
    ...arrows((A,d)=>[["","nudge-"+d],["Shift+","nudge-"+d+"-10"]].map(([shift,id])=>["Mod+"+shift+A,id,NUDGE,{was:"Ctrl+"+shift+A,wasWhen:"canvas && selection"}])),
    ...G.edit,["Mod+P","print"],["Mod+D","duplicate","schematic"],
    ...G.swap,
    ["Mod+Shift+P","command-palette"],["F1","command-palette"],["/","insert-palette"],...G.jump,
    ...G.turn,...G.pointer,...TUNING_PAIRS,...G.tuning,...G.route,["*","route-layer-next","routing"],...G.moving.map(row=>[...row.slice(0,3),NEW]),
    ...arrows((A,d)=>[[A,"cursor-"+d,"canvas"],["Shift+"+A,"cursor-"+d+"-10","canvas"]]),
    ...G.remove,...G.zoom,...G.keys,...G.views,
    ["Ctrl+F","flip-board","pcb && canvas"],["R","rotate","!moving"],["R","rotate-cw","moving && rotatable"],
    ["+","zoom-in"],["Mod++","zoom-in","",NEW],["-","zoom-out"],
    ["M D","drag-object","",NEW]
  ];
  K.definePreset("classic",{rows:CLASSIC});
  // KiCad-like: the keys of KiCad 10 wherever Waffle has the command (its *_actions.cpp and router_tool.cpp), on top of
  // Waffle Classic. A key of KiCad's takes the Altium sequences that start with it: on sheets P, T and S. Boards keep them
  // (KiCad's P, T and D there have no command here, or one that G has).
  const FREE=" && !placing && !carrying && !dragging",BOARD="pcb"+FREE,SHEET="schematic"+FREE;
  K.definePreset("kicad",{base:"classic",without:["deselect","fit","fit-objects","goto-object","goto-location","grid-next","grid-prev","grid-picker","toggle-units","measure"],rows:[
    // Both editors.
    ["R","rotate-ccw","!routing",NEW],["Shift+R","rotate-cw","!routing",NEW],["M","move-object","!placing"],["G","drag-object","!placing",NEW],["A","library","!placing"],
    ["E","tool-properties","canvas && canProperties",NEW],["E","move-properties","canvas && (carrying || dragging) && !canProperties && !tuning",NEW],["E","board-properties","!placing && !carrying && !dragging",NEW],
    ["Mod+D","duplicate","",NEW],["Mod+Shift+V","paste-special","",NEW],["Mod+Shift+A","deselect","",NEW],["Mod+Shift+S","save-as","",NEW],["End","escape-done","interactive",NEW],
    ["`","highlight-net","",NEW],["~","query-clear","",NEW],["/","route-bend","routing || corners",NEW],["Mod+/","route-mode","routing || corners",NEW],
    ["F1","zoom-in-pointer","",NEW],["F2","zoom-out-pointer","",NEW],["Mod+-","zoom-out","",{was:"F2"}],["Home","fit"],["Mod+Home","fit-objects"],
    ["F8","eco","",NEW],["Mod+Shift+F3","drc-next","",NEW],["N","grid-next","!routing"],["Shift+N","grid-prev","!routing"],["Mod+U","toggle-units"],["Mod+Shift+M","measure"],
    ["Alt+S","swap-components"],["T W S",""],["Mod+F1","shortcuts"],["Shift+F1",""],["Mod+?","cheatsheet"],["Mod+Shift+/","cheatsheet"],
    ...arrows((A,d)=>[["Shift+"+A,"camera-pan-"+d,"canvas",NEW],["Mod+"+A,"cursor-"+d+"-10","canvas && (!selection || carrying)",NEW]]),
    // Boards. In 3D, + and - go on zooming.
    ["X","route","pcb && !routing"],["6","route-diffpair","pcb && !routing",NEW],["7","length-tune","pcb && !routing",NEW],["8","length-tune-pair","pcb && !routing",NEW],["9","length-tune-skew","pcb && !routing && !view3d",NEW],
    ["F","flip-side","pcb && !view3d && (selection || carrying)",NEW],["L","flip-side","pcb && (carrying || view3d && selection)",{wasWhen:"pcb && (moving || tool == place || dragging || view3d && selection)"}],
    ["L","lock",BOARD+" && !view3d && !allLocked",NEW],["L","unlock",BOARD+" && !view3d && allLocked",NEW],["L","","pcb",NEW],["L","","!pcb"],
    ["U","select-connection",BOARD,NEW],["B","repour",BOARD,NEW],["Mod+F","find","pcb",NEW],["Mod+E","library:footprint-editor","pcb",NEW],
    ["Mod+Shift+X","via","pcb",{was:"Mod+Shift+V"}],["Mod+Shift+T","label","pcb"],["Mod+Shift+L","pcb-line","pcb",NEW],["Mod+Shift+H","pcb-dim-linear","pcb",NEW],["Mod+Shift+K","pcb-keepout-region","pcb",NEW],
    ["Alt+Z","polygon-pour","pcb",NEW],["Shift+C","pcb-pour-cutout","pcb",NEW],["+","layer-next","pcb && !view3d",NEW],["-","layer-prev","pcb && !view3d",NEW],["H","layer-mode","pcb",NEW],
    ["Alt+3","view-3d","pcb",NEW],["Z","view3d-top","view3d",NEW],["Shift+Z","view3d-bottom","view3d",NEW],
    ["V","route-via","routing",NEW],["W","route-width","routing",NEW],["Shift+W","route-width-prev","routing",NEW],["Q","route-width-pick","routing",NEW],["'","route-via-size","routing",NEW],["\\","route-via-size-prev","routing",NEW],
    ["1","length-gap-up","tuning",{was:"4"}],["2","length-gap-down","tuning",{was:"3"}],["3","length-amplitude-up","tuning",{was:"2"}],["4","length-amplitude-down","tuning",{was:"1"}],["Mod+L","length-properties","tuning",NEW],
    // Sheets.
    ["W","route","schematic && !routing"],["W",""],["B","sch-bus",SHEET,NEW],["Z","sch-bus-entry",SHEET,NEW],["J","junction","schematic && !placing"],["Q","sch-noerc",SHEET,NEW],
    ["L","label",SHEET,{wasWhen:"schematic && !placing"}],["Mod+L","sch-offsheet","schematic",NEW],["H","sch-port",SHEET,NEW],["P","sch-power",SHEET,NEW],["S","sch-sheet-symbol",SHEET,NEW],
    ["T","sch-text",SHEET,NEW],["I","sch-line",SHEET,NEW],["X","mirror-x","schematic && (carrying || !dragging)",{wasWhen:"schematic && (placing || dragging)"}],["Y","mirror-y","schematic && (carrying || !dragging)",{wasWhen:"schematic && (placing || dragging)"}],
    ["U","rename-object",SHEET,NEW],["F","swap-variant-pick",SHEET,NEW],["Mod+E","library:symbol-editor","schematic",NEW],["Alt+Up","sch-hierarchy-up","schematic",NEW],["Alt+Backspace","sch-hierarchy-up","schematic",NEW]
  ]});
  // VS Code-like: VS Code meanings everywhere, built on the Altium-style default (which already has
  // the VS Code keys that clash with nothing). VSCODE_DECISIONS lists each decision.
  K.definePreset("vscode",{base:"altium",rows:[
    ["Mod+P","quick-open"],["Mod+E","quick-open"],["Mod+G","goto-location"],["Mod+Shift+O","goto-object"],["Mod+T","goto-object"],
    ["Mod+W","close-document","!routing"],["Ctrl+W","keep-routing","routing"],["P T","route","pcb","Route track"],["U T","route","pcb","Interactive routing",NEW],["Mod+Shift+T","reopen-document"],
    ["Mod+J","messages"],["Mod+Shift+M","messages"],["Mod+Shift+F","find-replace"],["Mod+Alt+F","find-replace"],
    ["Ctrl+Tab","doc-next"],["Mod+PageDown","doc-next"],["Ctrl+Shift+Tab","doc-prev"],["Mod+PageUp","doc-prev"],["Mod+K Mod+H","shortcuts"]
  ]});
  // [key, VS Code meaning, Altium-style default, VS Code-like preset, why]. Rendered into docs/shortcuts.md.
  const VSCODE_DECISIONS=[
    ["Mod+Shift+P / F1","Quick search","Quick search","Quick search","Same meaning everywhere."],
    ["Mod+P","Quick open","Quick open","Quick open","Quick open lists the project's documents and recent files (2026-11-23; was Print, as in Altium). Print stays on File › Print…."],
    ["Mod+E","Quick open (Windows)","—","Quick open",""],
    ["Mod+Shift+O","Go to symbol in editor","Jump to object","Jump to object","Free in Altium: added to the default."],
    ["Mod+T","Go to symbol in workspace","—","Jump to object",""],
    ["Mod+G","Go to line","Set snap grid (Altium)","Jump to location","The default keeps Altium's grid; Jump to Location is also J L."],
    ["Mod+F","Find","Find in project","Find in project","The palette, filtered to the project's objects, nets, designators, labels and text (2026-11-23; was Find text on sheets and Flip board on boards). Flip Board stays on V B."],
    ["Mod+H / Mod+Alt+F","Replace","Select net (boards) / Find and replace (sheets)","Find and replace (Ctrl+H on sheets, Mod+Alt+F everywhere)","Ctrl+H keeps Altium's Select Net on boards."],
    ["Mod+Shift+F","Search","Find and replace","Find and replace","Waffle's project-wide find and replace is its Search view."],
    ["Mod+B","Toggle primary side bar","Projects panel","Projects panel","Free in Altium."],
    ["Mod+Alt+B","Toggle secondary side bar","Properties panel","Properties panel","Free in Altium."],
    ["Mod+J","Toggle panel","Messages panel","Messages panel","The bottom panel is Messages."],
    ["Mod+Shift+M","Problems","Measure primitives (Altium)","Messages panel","Measure Primitives stays on R P."],
    ["Mod+,","Settings","Preferences","Preferences",""],
    ["Mod+K Mod+S","Keyboard shortcuts","Keyboard shortcuts","Keyboard shortcuts",""],
    ["Mod+K Mod+T","Colour theme","Colour theme picker","Colour theme picker",""],
    ["Mod+K Z","Zen mode","Zen mode","Zen mode","Owned by the docking work (dock.js)."],
    ["Mod+K ←/→, F6","Focus editor group","Focus pane / part","Focus pane / part",""],
    ["Mod+K W","Close editor group","Close split","Close split",""],
    ["Mod+1…9","Focus editor group N","Selection memory","Selection memory","Reserved for selection memory (store); panes use Mod+K ←/→ and F6."],
    ["Ctrl+Tab / Ctrl+Shift+Tab","Quick switch editors","Document switcher","Document switcher","Hold Ctrl and tap Tab; release to switch."],
    ["Mod+Alt+→ / ←","Next / previous editor","Next / previous document","Next / previous document",""],
    ["Mod+PageDown / PageUp","Next / previous editor","Fit document / fit objects (Altium)","Next / previous document","Fit stays on V D and V F."],
    ["Mod+W","Close editor","— (⌘W is the window; Ctrl+W routes, Altium)","Close document tab (not while routing)","Ctrl+W keeps routing while a route is live; P T and W still route."],
    ["Mod+F4","Close editor (Windows/Linux)","Close document tab","Close document tab",""],
    ["Mod+Shift+T","Reopen closed editor","Align top (Altium)","Reopen closed document tab","Align Top stays on A T and E G T."],
    ["Mod+Shift+E","Explorer","Focus Projects","Focus Projects",""],
    ["Mod+Shift+X","Extensions","Extensions","Extensions",""],
    ["Ctrl+`","Terminal","Scripting console","Scripting console",""],
    ["F2","Rename symbol","Rename designator or net","Rename designator or net","Opens the Properties field; not while placing."],
    ["Mod+= / Mod+- / Mod+0","Zoom in / out / reset","Zoom in / out / fit","Zoom in / out / fit",""],
    ["Mod+N","New file","New project","New project",""],
    ["Mod+? (Mod+Shift+/)","Keyboard shortcuts reference","Cheat sheet overlay","Cheat sheet overlay","Also in KiCad-like. Waffle Classic keeps its frozen table (Help menu and palette)."],
    ["Mod+D","Add next occurrence","Duplicate (Altium)","Duplicate","Not applicable to a canvas; Altium kept."],
    ["Mod+L","Expand line selection","View configuration (Altium)","View configuration","Not applicable; Altium kept."],
    ["Mod+R","Open recent","Rubber stamp (Altium)","Rubber stamp","Recent files are in Quick open (Mod+P)."],
    ["Alt+← / Alt+→","Go back / forward","Previous / next view","Previous / next view","Same idea: view history."],
    ["F8 / Shift+F8","Next / previous problem","Next / previous violation","Next / previous violation",""]
  ];
  // Allegro-like (Cadence Allegro PCB Editor habits), built on the Altium-style default: the function keys of
  // Allegro's stock env file, Ctrl+R rotate (the usual `alias ~R angle 90`), and X opens the command line for
  // typed coordinates (x X Y, ix DX, iy DY; command-bar.js). Each mapping, and each Allegro feature with no
  // Waffle equivalent, is in ALLEGRO_DECISIONS and docs/shortcuts.md ("Allegro keys").
  const ALLEGRO=[
    ["F2","fit","","Zoom fit"],["F3","route","!routing","Add connect"],["F4","toggle-right","","Show element"],["F5",""],
    ["F6","escape-done"],["F7","route-back","routing","Oops"],["F7","undo","!routing","Oops"],
    ["F8","escape-cancel"],["F9","escape-cancel"],["Shift+F8",""],
    ["F10","grid","","Grid toggle"],["F11","zoom-in"],["F12","zoom-out"],
    ["Ctrl+R","rotate-ccw","rotatable && !routing","Rotate 90°"],["Mod+R","rubber-stamp","!rotatable && !dragging",{wasWhen:"!rotatable"}],
    ["X","command-bar","pcb || !placing && !carrying && !dragging","x coordinates",{wasWhen:"pcb || !placing && !dragging"}],["Mod+Shift+A","deselect"]
  ];
  K.definePreset("allegro",{base:"altium",rows:ALLEGRO});
  // [Allegro key or command, Allegro meaning, Waffle key in this preset, Waffle command, notes]. "—" = no equivalent.
  const ALLEGRO_DECISIONS=[
    ["F2","zoom fit","F2","Fit design","F also fits the design. Mod+0 fits the document."],
    ["F3","add connect","F3","Route (track on boards, wire on sheets)","P T, W and Ctrl+W still route."],
    ["F4","show element","F4","Properties panel","Waffle shows the picked object's details in Properties instead of a report window."],
    ["F5","redraw","—","—","Waffle redraws continuously; there is nothing to refresh. F5 is left free (the default's Net colour override is on View)."],
    ["F6","done","F6","Done: end the current command","Commits what the command has made and returns to Select (a route is kept, a placement is ended)."],
    ["F7","oops","F7","Retract the last routing click; Undo otherwise","Backspace still retracts while routing."],
    ["F8, F9","cancel","F8, F9","Cancel the current command","Discards the unfinished route or placement and returns to Select. Next Violation stays on Tools."],
    ["F10","grid toggle","F10","Toggle visible grid",""],
    ["F11, F12","zoom in, zoom out","F11, F12","Zoom in, zoom out","On macOS, F11 is Show Desktop unless the function keys are set to standard function keys."],
    ["Ctrl+R","rotate 90° while moving (alias ~R angle 90)","Ctrl+R","Rotate anticlockwise","Only while something can rotate; Ctrl/⌘+R stays Rubber stamp otherwise."],
    ["x X Y","pick at an absolute coordinate","X, then x X Y","Coordinate entry (command line)","Typed during placement or routing; the point snaps like a click. Edit › Coordinate entry… opens it too."],
    ["ix DX, iy DY","pick relative to the last pick","X, then ix / iy / ixy","Coordinate entry (command line)","Relative to the last point you clicked or entered."],
    ["Right-click › Done / Oops / Cancel","finish, undo a pick, abort","F6 / F7 / F8","Done / Oops / Cancel","Waffle's right-click ends the current stage, as in Altium; the Allegro pop-up menu is not reproduced."],
    ["Right-click › Next","next candidate under the pointer","—","—","No equivalent: click again to cycle overlapping objects."],
    ["Strokes (right-drag gestures)","stroke commands (copy, move, zoom, undo…)","—","—","Right-drag pans in Waffle; there is no stroke recogniser."],
    ["Typed commands (add connect, slide, move, delete, show element, zoom fit…)","the command console","X, then the command","The command line maps the common ones","add connect, slide, move, delete, show element, show measure, zoom fit/in/out, grid toggle, undo, redo, done, oops, cancel. Anything else: Quick Search."],
    ["Environment aliases / funckey","user key bindings in the env file","—","Tools › Keyboard shortcuts…","Waffle imports VS Code keybindings, not Allegro env files."],
    ["Design Workflow / Options, Find and Visibility panes","the right-hand panes","—","Properties, Filter and View Configuration panels","Not key bindings."]
  ];
  // Modern (Mac): ⌘-centric, single letters for tools as in Figma, no two-key Altium sequences; rare commands on
  // ⌘K ⌘<key> chords (⌘K alone opens the command palette at once; the palette then takes the second ⌘ key).
  // Design and rationale: docs/keymap-modern-mac.md (generated from MODERN and MODERN_WHY by gen-shortcuts.py).
  const LEAD={lead:true},SEL="selection && !placing",PCB_IDLE="pcb && !placing",SCH_IDLE="schematic && !placing",
    TURNS="rotatable && !routing && (carrying || placing)",TURNED={wasWhen:"rotatable && !routing && (placing || dragging)"},ROUTED={wasWhen:"!placing && !dragging"},
    MIRROR="schematic && (selection || placing || carrying)",MIRRORED={wasWhen:"schematic && (selection || placing || dragging)"};
  const MODERN=[
    // App and file (macOS conventions).
    ["Mod+N","new"],["Mod+O","open"],["Mod+S","save"],["Mod+Shift+S","save-as"],["Mod+P","print"],["Mod+W","close-document"],["Mod+Shift+T","reopen-document"],
    // Command palette: ⌘K (lead of the ⌘K chords) and ⇧⌘P.
    ["Mod+K","command-palette","",LEAD],["Mod+Shift+P","command-palette"],["F1","command-palette"],["/","search"],["Mod+Shift+O","quick-open"],
    // Edit.
    ["Mod+Z","undo"],["Mod+Shift+Z","redo"],["Mod+Y","redo"],["Mod+Alt+Z","history"],["Mod+X","cut"],["Mod+C","copy"],["Mod+V","paste"],["Mod+Shift+V","paste-special"],["Mod+Alt+V","clipboard-picker"],
    ["Mod+A","select-all"],["Mod+Shift+A","deselect"],["Mod+D","duplicate"],
    ...G.remove,["Escape","escape","",null,true],
    ["Mod+F","find"],["Mod+Shift+F","find-replace"],["Mod+E","find-similar",SEL],
    ["Mod+L","goto-location","!placing"],["Mod+L","command-bar","placing"],
    ["Mod+G","union-create","pcb && selection"],["Mod+Shift+G","union-break","pcb && selection"],["Mod+Shift+L","lock","pcb && selection"],["Mod+Alt+Shift+L","unlock","pcb && selection"],
    ["Enter","rename-object","canvas && selection && !placing && !cursorAt"],
    // Align (Figma: ⌥A ⌥D ⌥W ⌥S ⌥H ⌥V).
    ["Alt+A","align-left","selection"],["Alt+D","align-right","selection"],["Alt+W","align-top","selection"],["Alt+S","align-bottom","selection"],
    ["Alt+H","align-hcenter","selection"],["Alt+V","align-vcenter","selection"],["Alt+Shift+H","distribute-h","selection"],["Alt+Shift+V","distribute-v","selection"],["Alt+G","align-grid","selection"],
    // Rotate and flip.
    ["R","rotate-ccw",TURNS,TURNED],["Shift+R","rotate-cw",TURNS,TURNED],
    ["Mod+R","rotate-ccw","rotatable && !routing"],["Mod+Shift+R","rotate-cw","rotatable && !routing"],
    ["F","flip-side","pcb && !view3d && (selection || carrying)",{wasWhen:"pcb && !view3d && (selection || placing || dragging)"}],["L","flip-side","pcb && view3d && (selection || carrying)",NEW],
    ["Shift+H","mirror-x",MIRROR,MIRRORED],["Shift+V","mirror-y",MIRROR,MIRRORED],
    // Tools: one letter each, as in Figma (V move, H hand).
    ["V","select","!routing","Select"],["H","pan","","Hand (pan)"],["R","route","!placing && !carrying","Route",ROUTED],["W","route","!placing && !carrying","Wire",ROUTED],
    ["P","library","!placing","Place part"],["Shift+P","polygon-pour",PCB_IDLE],["Shift+P","sch-power",SCH_IDLE],
    ["N","label",SCH_IDLE,"Net label"],["N","unrouted",PCB_IDLE,"Unrouted connections"],["T","sch-text",SCH_IDLE,"Text"],["T","label",PCB_IDLE,"Text (string)"],
    ["J","junction",SCH_IDLE],["B","sch-bus",SCH_IDLE],["Shift+V","via",PCB_IDLE],["D","route-diffpair",PCB_IDLE],
    ["U","length-tune",PCB_IDLE],["Shift+U","length-tune-pair",PCB_IDLE,"Diff pair tuning"],
    ["M","measure","!placing","Measure"],["Shift+M","measure-primitives",PCB_IDLE,"Measure clearance"],["L","view-config",PCB_IDLE+" && !(view3d && (selection || carrying))","Layers",{wasWhen:PCB_IDLE}],
    ["C","comment-mode","!placing","Comment"],["Shift+L","lasso-select","!placing"],["G","grid-next","","Next snap grid"],["Shift+G","grid-prev","","Previous snap grid"],["Shift+C","query-clear"],
    // View.
    ["Mod+=","zoom-in"],["Mod++","zoom-in"],["Mod+-","zoom-out"],K.documentFitBinding,["+","zoom-in"],["-","zoom-out"],["PageUp","zoom-in-pointer"],["PageDown","zoom-out-pointer"],
    ["Mod+[","view-back"],["Mod+]","view-forward"],["Alt+Left","view-back","!view3d",NEW],["Alt+Right","view-forward","!view3d",NEW],["]","layer-next","pcb && !tuning"],["[","layer-prev","pcb && !tuning"],["*","layer-signal-next","pcb"],
    ...G.views,
    // Panels and windows.
    ["Mod+B","toggle-left"],["Mod+Alt+I","toggle-right"],["Mod+I","toggle-right"],["Mod+J","messages"],["Mod+\\","split-toggle"],["Mod+Alt+\\","split-counterpart"],
    ["Ctrl+`","toggle-console"],["Mod+Shift+E","focus-projects"],["Mod+Shift+X","focus-extensions"],
    ["Ctrl+Tab","doc-next"],["Ctrl+Shift+Tab","doc-prev"],["Mod+}","doc-next"],["Mod+Shift+]","doc-next"],["Mod+{","doc-prev"],["Mod+Shift+[","doc-prev"],
    ...[1,2,3,4,5,6,7,8,9].map(n=>["Mod+"+n,"doc-tab-"+n]),
    ["Mod+?","cheatsheet"],["Mod+Shift+/","cheatsheet"],["Mod+'","drc-next","pcb"],["Mod+\"","drc-prev","pcb"],["Mod+Shift+'","drc-prev","pcb"],
    // Rare commands: ⌘K, then ⌘ and a letter.
    ["Mod+K Mod+T","theme-picker"],["Mod+K Mod+S","keyboard-shortcuts","","Keyboard shortcuts"],["Mod+K Mod+Z","zen-mode"],
    ["Mod+K Mod+U","toggle-units","","Units (mm / mil)"],["Mod+K Mod+G","grid-picker","","Snap grid…"],["Mod+K Mod+Shift+G","grid","","Show grid"],
    ["Mod+K Mod+R","rules"],["Mod+K Mod+L","stackup","pcb","Layer stack"],["Mod+K Mod+D","drc","","Design rule check"],["Mod+K Mod+E","compile","","Compile (ERC)"],
    ["Mod+K Mod+P","eco"],["Mod+K Mod+B","bom","","Bill of materials"],["Mod+K Mod+A","annotate","schematic","Annotate"],["Mod+K Mod+X","cross-probe","","Cross probe"],
    ["Mod+K Mod+F","flip-board","pcb","Flip board view"],["Mod+K Mod+W","split-close"],["Mod+K Mod+]","focus-pane-next","","Next pane"],["Mod+K Mod+[","focus-pane-prev","","Previous pane"],
    // Routing (inside a live route).
    ["Shift+Space","route-bend","routing || corners",{wasWhen:"routing"}],["M","route-mode","routing || corners",{wasWhen:"routing"}],["V","route-via","routing"],...G.route,["W","route-width-pick","routing"],["Shift+V","route-via-pick","routing"],
    ["Tab","tool-properties","canvas && canProperties"],
    ...TUNING_PAIRS,...G.tuning,...G.moving,
    // Arrows nudge the selection (Figma), step the cursor while placing, and pan the view otherwise. Space held pans (Figma).
    ...arrows((A,d)=>[[A,"nudge-"+d,"canvas && "+SEL],["Shift+"+A,"nudge-"+d+"-10","canvas && "+SEL],[A,"cursor-"+d,"canvas && placing"],["Shift+"+A,"cursor-"+d+"-10","canvas && placing"],
      [A,"camera-pan-"+d,"canvas && !selection && !placing"],["Shift+"+A,"camera-pan-"+d+"-fast","canvas && !selection && !placing"]]),
    ["Space","pan-hold"],...G.pointer
  ];
  // Commands that modules add keep their own keys in every set. These would bring Altium sequences (P M, D M M …) back.
  K.definePreset("modern",{rows:[...MODERN,["Mod+,","preferences"],["Mod+Alt+Shift+I","ai.askSelection"],["Shift+B","bus:route-bus","pcb","Bus routing"],["Mod+Alt+P","library:library-panel","","Library (parts)"]],without:["preferences","ai.askSelection","bus:route-bus","rooms:room-move","rooms:rooms-fit","multichannel:room-replicate","multichannel:mc-sync",
    "library:library-panel","library:footprint-wizard","library:footprint-editor","library:symbol-editor"]});
  // Why each Modern binding is what it is, by key (docs/keymap-modern-mac.md). Keys not listed take their command's note.
  const MODERN_WHY={
    "F1":"Open Quick Search.","/":"Search everything (commands, objects, documents).",
    "Mod+N":"macOS: New.","Mod+O":"macOS: Open.","Mod+S":"macOS: Save (repeated ⌘S is safe: incremental save).","Mod+Shift+S":"macOS: Save As / Duplicate.",
    "Mod+P":"macOS: Print stays standard. Quick open moves to ⇧⌘O.","Mod+W":"Tabbed Mac apps (Safari, Xcode): ⌘W closes the tab, in every context (a placement is cancelled first), so it never reaches the window's Close and quits.","Mod+Shift+T":"Safari and browsers: reopen the closed tab.",
    "Mod+K":"Linear, Raycast, Figma, Slack: ⌘K is Quick Search. It opens at once; the next ⌘ key runs a ⌘K chord (VS Code style).","Mod+Shift+P":"VS Code alias for Quick Search.",
    "Mod+Shift+O":"Xcode: Open Quickly.","Mod+Z":"macOS: Undo.","Mod+Shift+Z":"macOS: Redo.","Mod+Y":"PC fallback: Ctrl+Y redo (⌘Y is free on macOS).","Mod+Alt+Z":"Open History beside Undo and Redo.",
    "Mod+X":"macOS: Cut.","Mod+C":"macOS: Copy.","Mod+V":"macOS: Paste.","Mod+Shift+V":"Paste Special (Mac apps use ⇧⌘V for a special paste).","Mod+Alt+V":"Clipboard history: the visual clipboard.",
    "Mod+A":"macOS: Select All.","Mod+Shift+A":"Deselect (Illustrator, Affinity).","Mod+D":"Figma, Sketch: Duplicate.",
    "Backspace":"Delete the selection; while routing, retract the last click.","Delete":"As Backspace.","Escape":"Cancel or end the current stage; again returns to Select.",
    "Mod+F":"macOS: Find. Finds in the project: designators, nets, pins, labels and text.","Mod+Shift+F":"VS Code, Xcode: find in project (find and replace across documents).",
    "Mod+E":"macOS: Use Selection for Find. Here: find objects similar to the selection.","Mod+L":"Safari: the location bar; Xcode: go to line. Idle: jump to a location. While placing or routing: type the next point.",
    "Mod+G":"Figma, Sketch: Group. Boards: create a union. Waffle has no incremental find, so Find Next has nothing to repeat.","Mod+Shift+G":"Figma, Sketch: Ungroup (break the union).",
    "Mod+Shift+L":"Figma: Lock.","Mod+Alt+Shift+L":"Unlock (Waffle keeps Lock and Unlock separate).","Enter":"Finder: Return renames. With a selection, Enter edits its designator or net; while placing, it places at the keyboard cursor.",
    "Alt+A":"Figma: align left.","Alt+D":"Figma: align right.","Alt+W":"Figma: align top.","Alt+S":"Figma: align bottom.","Alt+H":"Figma: align horizontal centres.","Alt+V":"Figma: align vertical centres.",
    "Alt+Shift+H":"Distribute horizontally (Figma's ⌃⌥H would be AltGr on European PC layouts).","Alt+Shift+V":"Distribute vertically.","Alt+G":"Align to grid.",
    "R":"Route (Figma-style tool letter). While placing or moving something that rotates, R rotates it.","Shift+R":"Rotate the other way while placing; routing conflict mode while routing.",
    "Mod+R":"Rotate the selection without picking it up.","Mod+Shift+R":"Rotate the selection clockwise.","F":"KiCad: F flips a part to the other side. In 3D, flip the view (L flips the part).",
    "Shift+H":"Figma: flip horizontal (schematic mirror X).","Shift+V":"Figma: flip vertical (schematic mirror Y); on boards, the via tool; while routing, the via size chooser.",
    "V":"Figma: V is the move/select tool. While routing, V adds a via (KiCad).","H":"Figma: H is the hand tool.","W":"Wire (both editors run the route tool). While routing, W chooses the track width.",
    "P":"Place a component from the library.","Shift+P":"Boards: polygon pour. Sheets: power port.","N":"Sheets: net label. Boards: show unrouted connections.","T":"Text (sheets: text string; boards: string).",
    "J":"Junction.","B":"Bus.","Shift+B":"Bus routing.","D":"Differential pair routing.","U":"Length tuning (tune).","Shift+U":"Differential pair length tuning.",
    "M":"Measure. While routing, M cycles the corner mode (90°, 45°, free).","Shift+M":"Measure clearance between primitives.","L":"Layers (View Configuration). In 3D with something selected, L flips it to the other side, as in the Altium-style set, because F flips the view there.",
    "C":"Figma: C is comments (annotate mode).","Shift+L":"Lasso select.","G":"Next snap grid.","Shift+G":"Previous snap grid.","Shift+C":"Clear the filter and net highlight.",
    "Mod+=":"macOS: Zoom In.","Mod++":"As ⌘=.","Mod+-":"macOS: Zoom Out.","Mod+0":"The native View › Fit document shortcut.","+":"Figma: + zooms in.","-":"Figma: − zooms out.",
    "PageUp":"Zoom in at the cursor.","PageDown":"Zoom out at the cursor.","Mod+[":"Safari, Finder, Xcode: Back (view history).","Mod+]":"Forward (view history).","Alt+Left":"Previous view, where the layout has no [ key (German, French).","Alt+Right":"Next view, as ⌥←.",
    "]":"Figma: ] and [ move through layers. Next copper layer (also while routing).","[":"Previous copper layer.","*":"Next signal layer (Altium's numpad *).",
    "1":"Board planning mode.","2":"2D layout. While routing, add a via (Altium 2).","3":"3D view. While routing, next track width.","4":"While routing, next via size.",
    "0":"3D: view from the top.","9":"3D: view from the bottom.",
    "Mod+B":"VS Code, Xcode: toggle the left side bar (Projects).","Mod+Alt+I":"Safari, Chrome: ⌥⌘I is the inspector. Properties panel.","Mod+I":"Finder: Get Info. Properties panel.",
    "Mod+J":"VS Code: toggle the bottom panel (Messages).","Mod+\\":"VS Code: split the editor.","Mod+Alt+\\":"Split with the counterpart (board beside its schematic).",
    "Ctrl+`":"VS Code: the terminal (scripting console). ⌘` is macOS window cycling, so this stays on Control.","Mod+Shift+E":"VS Code: Explorer (Projects).","Mod+Shift+X":"VS Code: Extensions.",
    "Ctrl+Tab":"Safari: next tab.","Ctrl+Shift+Tab":"Safari: previous tab.","Mod+}":"Safari, Xcode, Terminal: ⌘} next tab.","Mod+Shift+]":"As ⌘}.","Mod+{":"Safari, Xcode, Terminal: ⌘{ previous tab.","Mod+Shift+[":"As ⌘{.",
    "Mod+1":"Safari, Chrome: ⌘1…⌘8 go to that tab, ⌘9 to the last.","Mod+?":"macOS Help shortcut: the keyboard cheat sheet.","Mod+Shift+/":"As ⌘?.",
    "Mod+'":"Xcode: ⌘' next issue (next DRC violation).","Mod+\"":"Xcode: ⌘\" previous issue.","Mod+Shift+'":"As ⌘\".",
    "Mod+K Mod+T":"VS Code: color theme.","Mod+K Mod+S":"VS Code: keyboard shortcuts.","Mod+K Mod+Z":"Zen mode (VS Code uses ⌘K Z; here every second key takes ⌘).",
    "Mod+K Mod+U":"Units (mm / mil).","Mod+K Mod+G":"Choose the snap grid.","Mod+K Mod+Shift+G":"Show or hide the grid.","Mod+K Mod+R":"Design rules.","Mod+K Mod+L":"Layer stack manager.",
    "Mod+K Mod+D":"Design rule check.","Mod+K Mod+E":"Compile (electrical rules).","Mod+K Mod+P":"Update the PCB from the schematics (ECO).","Mod+K Mod+B":"Bill of materials.",
    "Mod+K Mod+A":"Annotate schematics.","Mod+K Mod+X":"Cross probe to the other document.","Mod+K Mod+F":"Flip the board view.","Mod+K Mod+W":"VS Code: ⌘K W closes the split.",
    "Mod+K Mod+]":"Focus the next pane (VS Code uses ⌘K → , but ⌘ arrows would be Ctrl arrows on a PC, which macOS keeps for Spaces).","Mod+Alt+P":"Library panel (parts).","Mod+K Mod+[":"Focus the previous pane.",
    "Shift+Space":"While routing: which end the corner goes on (Altium's Space; Space pans here). While dragging: corner mode.",
    "Tab":"Properties of the active tool or the object being placed (routing width, via, component, net label, port); while length tuning, tuning properties.",",":"Smaller arc radius while routing; miter while tuning.",".":"Larger arc radius while routing; miter while tuning.",
    "Left":"Figma: arrows nudge the selection. While placing: step the cursor. Nothing selected: pan.","Shift+Left":"×10.","Space":"Figma: hold Space and move to pan, in every tool.",
    "Shift+F10":"Context menu (Windows convention).","ContextMenu":"Context menu key."
  };
  for(let n=2;n<=9;n++)MODERN_WHY["Mod+"+n]=n<9?"Tab "+n+", as ⌘1.":"The last tab (Safari, Chrome).";
  for(const d of ["Right","Up","Down"]){MODERN_WHY[d]="As ←.";MODERN_WHY["Shift+"+d]="×10.";}
  // Deliberately left off the Modern preset: [key, why].
  const MODERN_LEFT_OFF=[
    ["⌘H, ⌥⌘H","macOS: Hide Waffle, Hide Others."],["⌘M, ⌥⌘M","macOS: Minimize, Minimize All."],["⌘Q, ⇧⌘Q, ⌃⌘Q","Quit, Log Out, Lock Screen."],
    ["⌘⇥, ⌘`","App and window cycling."],["⌘Space, ⌃⌘Space, ⌥⌘Space","Spotlight, the emoji viewer, Finder search."],["⌃⌘F","Full screen (the native View menu)."],
    ["⌥⌘⎋, ⇧⌘⎋","Force Quit; Waffle's Pause all extensions kill switch."],["⇧⌘3, ⇧⌘4, ⇧⌘5","Screenshots."],["⌥⌘D","Show or hide the Dock."],
    ["⌃←, ⌃→, ⌃↑, ⌃↓","Mission Control and Spaces. (So nothing uses ⌘ arrows either: on a PC they would be Ctrl arrows.)"],
    ["F-keys","Mac keyboards make them media keys; the Allegro-like preset is the function-key profile."],
    ["Two-key Altium sequences (P W, T D …)","The point of this preset; rare commands are ⌘K chords or the palette instead."],
    ["⌘1…⌘9 selection memory, J 1…9 saved views","⌘1…⌘9 are document tabs here. Selection memory and saved views stay on Window › Selection memory and the palette."],
    ["⌘G Find Next","Waffle's find opens a list; there is no incremental find to repeat, so ⌘G groups as in Figma."],
    ["⇧⌘1 / ⇧1 zoom to fit (Figma)","Shift+digit types a different character on each layout; ⌘0 fits."],
    ["F2 rename","Return renames, as in Finder."],["Move object, Move selection and Drag (M M, M S, M D)","No free letter fits: M measures and V selects. Drag with the mouse to move. The commands stay in Quick Search, and Move object on the Active bar."],["Ctrl+W route, Ctrl+M measure, Ctrl+H select net","Altium-isms on Control; R, M and the palette replace them."]
  ];
  // Altium's own single keys on a sheet that the Altium-style set leaves off.
  const ALTIUM_LEFT_OFF=[
    ["Home","Redraw with the pointer in the centre","Waffle draws continuously and zooms about the pointer. There is no command that only centres."],
    ["Z","The Zoom menu","Waffle has no pop-up menu of zooms: the keys under View fit the document, the objects and the selection."],
    ["O","The Options menu","There is no such menu: Preferences and the sheet's Properties hold the options."],
    ["F3","Find the next text","Find lists every match at once, so there is no next one to go to."]
  ];
  // The Modern palette takes focus immediately. Continue its actual key sequence in the input.
  function continuation(lead,start,state,canvas,hint){
    let table=K.table(),pending=start;
    const atPath=(root,node)=>node.path.reduce((at,chord)=>at?.children?.get(chord),root);
    return (event,dispatch)=>{
      if(!pending||event.defaultPrevented||event.isComposing)return false;
      const latest=K.table();
      if(latest!==table){
        if(K.leadOf(atPath(latest.rootNode,start),state,canvas)?.id!==lead.id){pending=null;return false;}
        pending=atPath(latest.rootNode,pending);table=latest;
        if(!pending)return false;
      }
      if(K.eventKey(event)===K.MODIFIER)return false;
      const child=pending.children&&K.nodeFor(pending.children,event,state,canvas);
      if(!child||!K.live(child,state,canvas)){pending=null;return false;}
      event.preventDefault();
      if(event.repeat)return true;
      if(K.isPrefix(child,state,canvas)){pending=child;hint(K.hintText(child,state,canvas));return true;}
      pending=null;hint("");dispatch(K.firstPass(child.bindings,state,canvas));return true;
    };
  }
  return {classic:CLASSIC,vscodeDecisions:VSCODE_DECISIONS,allegro:ALLEGRO,allegroDecisions:ALLEGRO_DECISIONS,modern:MODERN,newCommands:NEW_COMMANDS,modernWhy:MODERN_WHY,modernLeftOff:MODERN_LEFT_OFF,altiumLeftOff:ALTIUM_LEFT_OFF,continuation};
})();
