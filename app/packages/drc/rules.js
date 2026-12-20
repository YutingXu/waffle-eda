"use strict";
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
// Design rules for PCB layouts: the stored rule set, the rule engine shared by
// the Rules and Constraints Editor, the Design Rule Check panel (drc.js) and the
// MCP board runner, a query API for routers and exporters, and the editor dialog.
//
// Rule set format (a board's view of the project rule book, project-rules.js; .waffle-rules files), always in millimetres:
//   version 2  {format:"atrium-rules", version:2, units:"mm",
//               list:[{id,type,name,comment,enabled,priority,scope,scope2?,...constraints}],
//               netClasses?:{Class:[net,...]},
//               diffPairs?:[{name,positive,negative}], diffPairClasses?:{Class:[pairName,...]},
//               netCurrents?:{NET:amps}, classCurrents?:{Class:amps},
//               defaults:{clearance?,trackWidth?,viaDrill?}, nets:{NET:{...}}}
//   Width and Differential Pairs Routing rules may name an impedance profile
//   (impedanceProfile, stored only when set): the stack-up profile then gives
//   the per-layer min/preferred/max width and gap (WaffleStackup.profileValues).
//   version 1  {format:"atrium-rules", version:1, units:"mm", defaults:{clearance,trackWidth,viaDrill}, nets:{...}}
// Version 1 still validates, checks and imports exactly as before. It becomes
// version 2 when the editor applies it. In version 2, `defaults` and `nets` are
// a derived summary of the highest-priority All and InNet minimums, written for
// older readers of the file; `list` is authoritative.
//
// Priority: 1 is highest. For each object the first enabled rule of a type whose
// scope matches applies. Two-object rules (Clearance, Short-Circuit) apply when
// one object matches the first scope and the other matches the second.
globalThis.WaffleRules = (() => {
  // EPS: 10 nm. Altium stores lengths in 1/10000 mil, so an imported 0.3 mm hole is 0.2999994 mm; size limits must not fail on that rounding.
  // Maximum route bounds can span the signed Altium coordinate range (1/10000 mil).
  const A=globalThis.Waffle, EPS=1e-5, MIL=.0254, MAX_LENGTH=1000, MAX_ALTIUM_LENGTH=5454.609, DEFAULT_SOLDER=.1016;
  const plain=o=>o!==null && typeof o==="object" && !Array.isArray(o);
  const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
  const cmp=(a,b)=>a<b?-1:a>b?1:0;
  const fail=message=>{throw Error(message);};
  const now=()=>globalThis.performance?.now?performance.now():Date.now();
  function setOwn(o,k,v){Object.defineProperty(o,k,{value:v,enumerable:true,writable:true,configurable:true});return v;}
  const newId=()=>globalThis.Waffle.id();

  // ---------------------------------------------------------------- units
  const unitOf=u=>u==="mil"?"mil":"mm";
  const TO_MM={mm:1,mil:MIL,mils:MIL,th:MIL,thou:MIL,in:25.4,inch:25.4,inches:25.4,um:.001,"µm":.001,"μm":.001,cm:10};
  // Bare numbers are read in `unit`; an explicit suffix wins. Returns mm or NaN.
  function parseLength(text,unit="mm"){
    const m=/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mils?|thou|th|inch(?:es)?|in|um|µm|μm|cm)?$/i.exec(String(text??"").trim());
    if(!m)return NaN;
    const n=Number(m[1])*TO_MM[(m[2]||unitOf(unit)).toLowerCase()];
    return Number.isFinite(n)?Math.round(n*1e6)/1e6+0:NaN;
  }
  function lengthValue(mm,unit){const u=unitOf(unit);return Number((u==="mil"?mm/MIL:mm).toFixed(u==="mil"?3:4))+0;}
  function formatLength(mm,unit,compact){
    if(mm==null||!Number.isFinite(mm))return "—";
    return lengthValue(mm,unit)+(compact?"":" ")+unitOf(unit);
  }
  function formatValue(value,unit,customUnit,compact){
    if(customUnit!=null){
      if(value==null||!Number.isFinite(+value))return "—";
      return String(Math.round((+value)*100)/100)+customUnit;
    }
    return formatLength(value,unit,compact);
  }

  // ---------------------------------------------------------------- version 1
  const specs=[
    {key:"clearance",title:"Copper clearance",description:"Edge-to-edge gap between different named nets on overlapping copper layers."},
    {key:"trackWidth",title:"Track width",description:"Minimum width of each routed copper track."},
    {key:"viaDrill",title:"Via drill",description:"Minimum drill diameter of each via."}
  ];
  const defaults=()=>({format:"atrium-rules",version:1,units:"mm",defaults:{clearance:.20,trackWidth:.15,viaDrill:.30},nets:{}});
  const permitted=new Set(specs.map(s=>s.key));
  function checkGroup(group,all) {
    if(!plain(group)||Object.keys(group).some(k=>!permitted.has(k)))throw Error("The rules contain an unknown or malformed minimum.");
    for(const {key,title} of specs) {
      if(!own(group,key)&&!all)continue;
      const v=group[key];
      if(typeof v!=="number"||!Number.isFinite(v)||v<=0||v>MAX_LENGTH)throw Error(title+" must be greater than zero and at most 1000 mm.");
    }
  }
  function checkNets(nets){
    if(!plain(nets))throw Error("Net overrides must be a mapping of net names to minimums.");
    for(const [name,group] of Object.entries(nets)) {
      if(!name.trim()||name!==name.trim()||name.length>512)throw Error("Each override needs a valid net name.");
      checkGroup(group,false);
    }
  }
  function validateV1(rules){
    if(Object.keys(rules).some(k=>!["format","version","units","defaults","nets"].includes(k)))throw Error("This file contains unsupported rule settings.");
    checkGroup(rules.defaults,true);checkNets(rules.nets);
    return rules;
  }

  // ---------------------------------------------------------------- rule types
  const L=(key,label,def,extra)=>({key,label,kind:"length",def,...extra});
  const C=(key,label,options,def)=>({key,label,kind:"choice",options,def});
  const TOPOLOGY=[["shortest","Shortest"],["horizontal","Horizontal"],["vertical","Vertical"],["daisyChainSimple","Daisy-Simple"],["daisyChainMidDriven","Daisy-MidDriven"],["daisyChainBalanced","Daisy-Balanced"],["starburst","Starburst"],["flyBy","Fly-by"],["tBranch","T-branch"]];
  // hs-topology: topologies the DRC checks (topology.js); the others steer the ratsnest and routers only.
  const TOPO_CHECKED=new Set(["daisyChainSimple","daisyChainMidDriven","daisyChainBalanced","starburst","flyBy","tBranch"]);
  const CORNERS=[["45","45 degrees"],["90","90 degrees"],["rounded","Rounded"]];
  const PACKAGES=[["default","Default (any component)"],["bga","BGA"],["lcc","LCC"],["soic","SOIC"],["small","Small components"]];
  const FANOUT_STYLE=[["auto","Auto"],["inline","Inline rows"],["staggeredIn","Staggered in"],["staggeredOut","Staggered out"],["underPads","Under pads"]];
  const FANOUT_DIRECTION=[["disable","Disable"],["in","In only"],["out","Out only"],["inThenOut","In then out"],["outThenIn","Out then in"],["alternating","Alternating in and out"]];
  const VIA_PLACEMENT=[["close","Close to pad (follow rules)"],["centered","Centered between pads"]];
  const WIDTH_LAYER_VALUES={widthMin:"min",widthPreferred:"preferred",widthMax:"max"};
  const WIDTH_LAYER_KEYS=Object.keys(WIDTH_LAYER_VALUES);
  const PAIR_KEYS=[...WIDTH_LAYER_KEYS,"gapMin","gapPreferred","gapMax"];
  // Polygon Connect Style. "polygon" defers to each polygon's own Connect Style;
  // "auto" is the smart per-pad choice made by WafflePolygonPour.
  const CONNECT=[["auto","Auto (smart)"],["relief","Relief Connect"],["direct","Direct Connect"],["none","No Connect"],["polygon","As set on the polygon"]];
  const CONNECT_KINDS=[["th","Through-hole pads"],["smd","SMD pads"],["via","Vias"]];
  const CONNECT_KEYS=["style","conductorWidth","entries","angle","airGap"];
  // Clearance object-kind matrix, as Altium's Clearance rule: an optional sparse map of
  // "kindA-kindB" (kinds in this order, A not after B) to a gap in mm. A missing cell, or
  // no matrix at all (the default "single value for all" mode), uses the rule's gap.
  // Hole cells are checked only where set: a plated hole lies inside its own pad copper.
  const CLEAR_KINDS=[["track","Track"],["arc","Arc"],["smd","SMD Pad"],["th","TH Pad"],["via","Via"],["fill","Fill"],["poly","Polygon"],["region","Region"],["text","Text"],["hole","Hole"]];
  const CK_INDEX=new Map(CLEAR_KINDS.map(([k],i)=>[k,i]));
  const clearKey=(a,b)=>CK_INDEX.get(a)<=CK_INDEX.get(b)?a+"-"+b:b+"-"+a;
  const CLEAR_PAIRS=[];for(let i=0;i<CLEAR_KINDS.length;i++)for(let j=i;j<CLEAR_KINDS.length;j++)if(!(CLEAR_KINDS[i][0]==="hole"&&CLEAR_KINDS[j][0]==="hole"))CLEAR_PAIRS.push(CLEAR_KINDS[i][0]+"-"+CLEAR_KINDS[j][0]);
  const CLEAR_PAIR_SET=new Set(CLEAR_PAIRS);
  // Gap between two object kinds under a clearance rule.
  const clearanceGap=(r,a,b)=>{const m=r.objects;if(m&&a&&b){const k=clearKey(a,b);if(own(m,k))return m[k];}return r.gap;};
  // A drilled hole has a design clearance only when the winning rule names its matrix cell.
  function clearanceLimit(r,a,b){
    if(!r)return null;
    if(a==="hole"||b==="hole"){
      const k=clearKey(a,b);
      return r.objects&&own(r.objects,k)?r.objects[k]:null;
    }
    return clearanceGap(r,a,b);
  }
  // Largest gap a rule can ask for (broad-phase reach).
  const clearanceMax=r=>{let g=r.gap;if(r.objects)for(const k in r.objects)if(r.objects[k]>g)g=r.objects[k];return g;};
  // Physical gaps are nonnegative. Measured scopes can still report missing data on pairs.
  function needsClearancePairs(rules){
    return rules.some(r=>!r||r.measured||r.gap!==0||r.objects!=null&&
      (!plain(r.objects)||Object.getOwnPropertyNames(r.objects).some(k=>!CLEAR_PAIR_SET.has(k)||r.objects[k]!==0)));
  }
  // Gap for copper that routing tools place (tracks, arcs and vias) against any copper
  // except polygons (repoured around new copper) and holes: the largest such cell.
  const ROUTED=new Set(["track","arc","via"]);
  function clearanceRoute(r){
    if(!r.objects)return r.gap;let g=-Infinity;
    for(const k of CLEAR_PAIRS){const [a,b]=k.split("-");if(!(ROUTED.has(a)||ROUTED.has(b))||a==="poly"||b==="poly"||a==="hole"||b==="hole")continue;const v=own(r.objects,k)?r.objects[k]:r.gap;if(v>g)g=v;}
    return g;
  }
  // Impedance profile link: omitted from the stored rule when not set.
  const PROFILE=(types)=>({key:"impedanceProfile",label:"Impedance profile",kind:"profile",def:null,optional:true,omitNull:true,profileTypes:types});
  // One neck-down concept: how far a track may run narrower than its rule (or profile window) at each end, into a pad.
  // Blank: the impedance profile's neck.maxLength, else NECK_DEFAULT (neckLength()). Read by routers and the checks.
  const NECK_DEFAULT=2.5,NECK=L("neckLength","Neck-down length per end",null,{optional:true,omitNull:true});
  const I=(key,label,def,min=1,max=500)=>({key,label,kind:"integer",min,max,def});
  const B=(key,label,def)=>({key,label,kind:"bool",def});
  const TYPES={
    clearance:{reads:["*"],category:"Electrical",title:"Clearance",altium:"Clearance",two:true,
      help:"Minimum edge-to-edge gap between copper objects of different nets on a shared copper layer. The object-kind matrix sets a different gap for each pair of object kinds (track, SMD pad, via, hole and so on); cells left empty use the minimum clearance.",
      fields:[L("gap","Minimum clearance",.2),{...B("ignoreFootprintPadPairs","Ignore pad-to-pad clearance within a footprint",false),optional:true,omitNull:true,def:null},{key:"objects",label:"Object clearances",kind:"clearanceMatrix",def:null,optional:true,omitNull:true}]},
    // Same-net clearance (same-net-clearance.js): non-touching copper on the same net.
    sameNetClearance:{category:"Electrical",title:"Same-Net Clearance",altium:"SameNetClearance",two:true,reads:["track","arc","via","pad","part","graphic"],
      help:"Minimum edge-to-edge gap between non-touching copper objects of the same net on a shared copper layer. Connected objects (zero gap) are allowed; near-misses closer than the clearance are reported.",
      fields:[L("gap","Minimum same-net clearance",.15),{...B("ignoreFootprintPadPairs","Ignore pad-to-pad clearance within a footprint (default: Yes)",true),optional:true,omitNull:true,def:null},{...B("checkSameTrack","Check non-adjacent segments of the same track (default: Yes)",true),optional:true,omitNull:true,def:null},{key:"objects",label:"Object clearances",kind:"clearanceMatrix",def:null,optional:true,omitNull:true}]},
    // Z-axis clearance (z-clearance.js): rigid-flex and HDI copper across the dielectric.
    zClearance:{reads:["*"],category:"Electrical",title:"Z-Axis Clearance",altium:"ZAxisClearance",
      help:"Minimum 3D distance between copper of different nets on two copper layers, through the dielectric of the layer stack: hypot(lateral gap, dielectric thickness). For rigid-flex and HDI stacks with thin dielectrics. Checks tracks, SMD pads and copper regions (vias and through-hole pads span their layers and are covered by Clearance); with Include polygon pours, also poured copper against other nets' copper on the other layer. View → Z-axis clearance overlay shows the violations.",
      fields:[L("gap","Minimum Z-axis clearance",.1),B("adjacentOnly","Adjacent copper layers only",true),{...B("pours","Include polygon pours",false),optional:true,omitNull:true}]},
    short:{reads:["*"],category:"Electrical",title:"Short-Circuit",altium:"ShortCircuit",two:true,
      help:"Reports copper that joins different nets. Uses the board connectivity graph.",fields:[{key:"allowed",label:"Allow short circuit",kind:"bool",def:false}]},
    // Current capacity (ipc2152.js): IPC-2152 current of tracks, pads (necks) and via barrels against an allowed temperature rise.
    currentCapacity:{reads:["*"],category:"Electrical",title:"Current Capacity",altium:"CurrentCapacity",help:"Each track segment, pad and via barrel of the nets in scope must carry the net's current within the allowed temperature rise: IPC-2152 (universal chart with copper-weight, board-thickness, plane and conductivity modifiers from the stack-up), the Brooks & Adam fit, or IPC-2221 for comparison. The current is the rule's own, else Net currents or Class currents; or the PDN Analyzer's analysed current per object (Tools › PDN Analyzer). Vias use the plated barrel cross-section. Each conductor is treated as isolated: Tools › Thermal › Temperature Rise Map shows the board as a whole.",
      fields:[{key:"current",label:"Required current (A, 0 = Net or Class currents)",kind:"amps",def:0},I("maxRise","Allowed temperature rise (°C)",10,1,100),C("method","Method",[["ipc2152","IPC-2152 chart + modifiers"],["brooksAdam","IPC-2152 (Brooks & Adam fit)"],["ipc2221","IPC-2221 (legacy)"]],"ipc2152"),
        C("source","Current",[["rule","Required current"],["pdn","PDN Analyzer currents"],["both","Larger of the two"]],"rule"),B("checkVias","Check via barrels",true),B("checkPads","Check pads (necks)",true),I("plating","Via plating (µm)",25,5,100)]},
    // Creepage and clearance by working voltage (creepage.js): IEC 62368-1, IEC 60664-1 or IPC-2221B tables.
    creepage:{reads:["*"],category:"Electrical",title:"Creepage Distance",altium:"CreepageByVoltage",two:true,
      help:"Copper of nets at different working voltages keeps the clearance and creepage the standard asks for them. Voltages are the ones you confirmed: a tag with a Voltage parameter or a voltage name (400V, Mains), or a signal confirmed as a rail; grounds count as 0 V, and nets without a confirmed voltage as 0 V unless set otherwise. Mains is reinforced from other circuits, basic to mains and to earth; other circuits from the check voltage are functional, at basic values. Creepage is the surface path: the straight gap unless a board cutout at least the groove width wide lies in the way. Inner layers have no clearance requirement and use pollution degree 1. Voltages known only from names, power ports and connectors are Design Insights instead.",
      fields:[C("standard","Standard",[["iec62368","IEC 62368-1"],["iec60664","IEC 60664-1"],["ipc2221b","IPC-2221B"]],"iec62368"),C("pollution","Pollution degree",[[1,"1"],[2,"2"],[3,"3"]],2),
        C("material","Material group",[["I","I (CTI 600 and above)"],["II","II (CTI 400 to 600)"],["IIIa","IIIa (CTI 175 to 400)"],["IIIb","IIIb (CTI 100 to 175)"]],"IIIb"),
        C("overvoltage","Overvoltage category",[["I","I"],["II","II"],["III","III"],["IV","IV"]],"II"),C("mainsInsulation","Mains to other circuits",[["reinforced","Reinforced"],["basic","Basic"]],"reinforced"),
        C("functional","Other circuits",[["basic","Basic insulation values"],["off","Not checked"]],"basic"),B("detectMains","Detect mains nets",true),
        I("mainsVoltage","Mains voltage when not named (V RMS)",250,1,1000),I("threshold","Check from (V)",30,1,1000),
        C("ipcClass","IPC-2221B external conductors",[["B2","B2 uncoated, up to 3050 m"],["B3","B3 uncoated, over 3050 m"],["B4","B4 permanent polymer coating"],["A5","A5 conformal coating"]],"B2"),
        C("unknown","Nets without a confirmed voltage",[["zero","Checked at 0 V"],["skip","Not checked"]],"zero")]},
    supplyNets:{reads:["*"],category:"Signal Integrity",title:"Supply Nets",altium:"SupplyNets",help:"Supply voltage used by Signal Integrity for the nets in scope.",
      fields:[{key:"voltage",label:"Supply voltage (V)",kind:"volts",def:0}]},
    modifiedPolygon:{reads:["*"],category:"Electrical",title:"Modified Polygon",altium:"UnpouredPolygon",help:"Checks whether polygons are shelved or require a repour. The batch check uses each polygon's stored fill and dependencies.",
      fields:[B("allowModified","Allow modified polygons",false),B("allowShelved","Allow shelved polygons",false)]},
    fabricationTestpoint:{category:"Manufacturing",title:"Fabrication Testpoint Style",altium:"FabricationTestpoint",reads:["via","pad","part"],help:"Checks assigned fabrication probes on the selected board sides. Circular land diameters and drill sizes use the board geometry. Preferred sizes describe the intended probe geometry.",
      fields:[L("minSize","Minimum diameter",0),L("preferredSize","Preferred diameter",null,{optional:true,info:true}),L("maxSize","Maximum diameter",null,{optional:true}),
        L("minHole","Minimum drill",0),L("preferredHole","Preferred drill",null,{optional:true,info:true}),L("maxHole","Maximum drill",null,{optional:true}),
        B("allowTop","Allow top-side probes",true),B("allowBottom","Allow bottom-side probes",true)],ranges:[["minSize","maxSize"],["minHole","maxHole"]]},
    fabricationTestpointUsage:{category:"Manufacturing",title:"Fabrication Testpoint Usage",altium:"FabricationTestpointUsage",reads:["via","pad","part","track"],help:"Requires each net in scope to have assigned fabrication testpoints on the allowed board sides. Assign probes in Tools › Testpoint manager….",
      fields:[B("required","Require fabrication testpoint",true),I("minCount","Minimum testpoints per net",1,0,100),B("allowTop","Allow top side",true),B("allowBottom","Allow bottom side",true),B("singleSided","All testpoints on one side",false)]},
    assemblyTestpoint:{category:"Manufacturing",title:"Assembly Testpoint Style",altium:"AssemblyTestpoint",reads:["via","pad","part"],help:"Checks assigned assembly (ICT) testpoints on the selected board sides for land diameter, drill size, grid alignment and probe-to-probe clearance.",
      fields:[L("minSize","Minimum diameter",0),L("preferredSize","Preferred diameter",null,{optional:true,info:true}),L("maxSize","Maximum diameter",null,{optional:true}),
        L("minHole","Minimum drill",0),L("preferredHole","Preferred drill",null,{optional:true,info:true}),L("maxHole","Maximum drill",null,{optional:true}),
        L("grid","Probe grid",0),L("clearance","Min probe-to-probe clearance",0),
        B("allowTop","Allow top-side probes",true),B("allowBottom","Allow bottom-side probes",true)],ranges:[["minSize","maxSize"],["minHole","maxHole"]]},
    assemblyTestpointUsage:{category:"Manufacturing",title:"Assembly Testpoint Usage",altium:"AssemblyTestpointUsage",reads:["via","pad","part","track"],help:"Requires each net in scope to have assigned assembly testpoints on the allowed board sides. Assign probes in Tools › Testpoint manager….",
      fields:[B("required","Require assembly testpoint",true),I("minCount","Minimum testpoints per net",1,0,100),B("allowTop","Allow top side",true),B("allowBottom","Allow bottom side",true)]},
    componentHeight:{reads:["*"],category:"Placement",title:"Height",altium:"Height",help:"Checks a component's authored 3D body or component height from the board surface. Preferred height is the display fallback for components without an authored height.",
      fields:[L("min","Minimum height",0),L("preferred","Preferred height",null,{optional:true,info:true}),L("max","Maximum height",null,{optional:true,upper:MAX_ALTIUM_LENGTH})],ranges:[["min","preferred","max"]]},
    unrouted:{reads:["*"],category:"Electrical",title:"Un-Routed Net",altium:"UnRoutedNet",
      help:"Reports connections of a net that copper does not join yet.",fields:[]},
    width:{reads:["*"],category:"Routing",title:"Width",altium:"Width",help:"Track width limits. The preferred width is used by routing tools and is not checked. With an impedance profile, each layer's min, preferred and max width come from the profile and its tolerance.",
      fields:[PROFILE(["single","cpw"]),L("min","Min width",.15),L("preferred","Preferred width",null,{optional:true,info:true}),L("max","Max width",null,{optional:true,upper:MAX_ALTIUM_LENGTH}),NECK,{key:"layers",label:"Per-layer values",kind:"layerTable",keys:WIDTH_LAYER_KEYS,def:null,optional:true,omitNull:true}],ranges:[["min","preferred","max"]]},
    routingTopology:{reads:["*"],category:"Routing",title:"Routing Topology",altium:"RoutingTopology",help:"Connection pattern of the net. Shortest, Horizontal and Vertical steer the ratsnest and routers only. Daisy chains, Fly-by, T-branch and Starburst are checked on the routed copper (topology.js): stubs off the trunk up to the max stub length, the load order (Design › Constraint manager › Topology sets a custom order and the source), and T-branch / Starburst arms balanced within the branch tolerance.",
      fields:[C("topology","Topology",TOPOLOGY,"shortest"),L("maxStub","Max stub length",null,{optional:true,omitNull:true}),L("branchTolerance","Branch length tolerance",null,{optional:true,omitNull:true})]},
    routingPriority:{reads:["*"],category:"Routing",title:"Routing Priority",altium:"RoutingPriority",help:"Order in which automatic routing handles nets. 100 is routed first.",
      fields:[{key:"value",label:"Routing priority",kind:"integer",min:0,max:100,def:0}]},
    routingLayers:{reads:["*"],category:"Routing",title:"Routing Layers",altium:"RoutingLayers",help:"Copper layers that tracks of matching nets may use.",
      fields:[{key:"excluded",label:"Allowed layers",kind:"layers",def:[]}]},
    routingCorners:{reads:["*"],category:"Routing",title:"Routing Corners",altium:"RoutingCorners",help:"Corner style and setback used by routing tools. Stored only.",
      fields:[C("style","Style",CORNERS,"45"),L("setbackMin","Min setback",2.54),L("setbackMax","Max setback",2.54)],ranges:[["setbackMin","setbackMax"]]},
    viaStyle:{reads:["*"],category:"Routing",title:"Routing Via Style",altium:"RoutingVias",help:"Via diameter and hole limits. Preferred values are used when placing vias.",
      fields:[L("diameterMin","Min via diameter",null,{optional:true}),L("diameterPreferred","Preferred via diameter",null,{optional:true,info:true}),L("diameterMax","Max via diameter",null,{optional:true}),
        L("holeMin","Min via hole",.3,{optional:true}),L("holePreferred","Preferred via hole",null,{optional:true,info:true}),L("holeMax","Max via hole",null,{optional:true})],
      ranges:[["diameterMin","diameterPreferred","diameterMax"],["holeMin","holePreferred","holeMax"]]},
    viaCount:{category:"Routing",title:"Via Count",altium:"ViaCount",reads:["via"],help:"Maximum number of vias permitted on each net in scope.",
      fields:[I("max","Max vias per net",2,0,10000)]},
    fanoutControl:{reads:["*"],category:"Routing",title:"Fanout Control",altium:"FanoutControl",help:"Fanout style for surface-mount pads, chosen by component package. Stored for fanout tools.",
      fields:[C("package","Package",PACKAGES,"default"),C("style","Fanout style",FANOUT_STYLE,"auto"),C("direction","Fanout direction",FANOUT_DIRECTION,"alternating"),C("viaPlacement","Via placement (BGA)",VIA_PLACEMENT,"close")]},
    diffPairsRouting:{reads:["*"],category:"Routing",title:"Differential Pairs Routing",altium:"DiffPairsRouting",help:"Width and gap of differential pair tracks and the longest uncoupled run. Layer rows override the rule values. With an impedance profile, width and gap per layer come from the profile and its tolerance.",
      fields:[PROFILE(["diff","cpw-diff"]),L("widthMin","Min width",.1),L("widthPreferred","Preferred width",.15,{optional:true,info:true}),L("widthMax","Max width",.3,{optional:true,upper:MAX_ALTIUM_LENGTH}),
        L("gapMin","Min gap",.1),L("gapPreferred","Preferred gap",.15,{optional:true,info:true}),L("gapMax","Max gap",.3),
        L("maxUncoupled","Max uncoupled length",6.35,{optional:true}),NECK,{key:"layers",label:"Per-layer values",kind:"layerTable",keys:PAIR_KEYS,def:{}}],
      ranges:[["widthMin","widthPreferred","widthMax"],["gapMin","gapPreferred","gapMax"]]},
    solderMask:{reads:["*"],category:"Mask",title:"Solder Mask Expansion",altium:"SolderMaskExpansion",help:"Mask opening growth beyond each pad edge. Negative values shrink the opening.",
      fields:[L("expansion","Expansion",DEFAULT_SOLDER,{signed:true}),{...B("tentTop","Tent top",false),optional:true,omitNull:true,def:null},{...B("tentBottom","Tent bottom",false),optional:true,omitNull:true,def:null}]},
    pasteMask:{reads:["*"],category:"Mask",title:"Paste Mask Expansion",altium:"PasteMaskExpansion",help:"Paste stencil opening growth beyond each pad edge. Negative values shrink the opening.",
      fields:[L("expansion","Expansion",0,{signed:true})]},
    solderMaskSliver:{category:"Mask",title:"Minimum Solder Mask Sliver",altium:"MinimumSolderMaskSliver",reads:["pad","via","part"],help:"Minimum solder mask web between adjacent solder mask openings on the same board side. Bridged openings (gang relief) are ignored unless Flag bridged openings is enabled.",
      fields:[L("min","Minimum solder mask sliver",.1),{...B("includeVias","Include untented vias",true),optional:true,omitNull:true,def:null},{...B("flagBridged","Flag bridged openings (gang relief)",false),optional:true,omitNull:true,def:null}]},
    smtToCorner:{category:"Manufacturing",title:"SMD To Corner",altium:"SMDToCorner",reads:["track","part","pad"],help:"Minimum (and optional maximum) straight track exit length from an SMD pad edge before the first bend.",
      fields:[L("min","Min distance to corner",.125),L("max","Max distance to corner",null,{optional:true})],ranges:[["min","max"]]},
    smtToPlane:{category:"Manufacturing",title:"SMD To Plane",altium:"SMDToPlane",reads:["track","via","part","pad"],help:"Maximum routed or direct distance from an SMD pad to a via connecting it to a plane on the same net.",
      fields:[L("max","Max distance to plane via",2.54)]},
    smtNeckDown:{category:"Manufacturing",title:"SMD Neck-Down",altium:"SMDNeckDown",reads:["track","part","pad"],help:"Allowed track width entering an SMD pad expressed as a percentage of the pad width.",
      fields:[I("minPercent","Min neck-down (%)",50,1,100),I("maxPercent","Max track-to-pad width (%)",100,1,500)],ranges:[["minPercent","maxPercent"]]},
    acuteAngle:{category:"Manufacturing",title:"Acute Angle",altium:"AcuteAngle",reads:["track"],help:"Minimum permitted angle between consecutive track segments or intersecting tracks of the same net and layer. Angles below the threshold form etch acid traps.",
      fields:[I("minAngle","Minimum angle (°)",90,1,179)]},
    viasUnderSmd:{category:"Manufacturing",title:"Vias Under SMD",altium:"ViasUnderSMD",reads:["via","part","pad"],help:"Controls whether vias may be placed inside surface-mount (SMD) pads. Unfilled vias under SMD pads can wick solder during reflow; filled and capped (IPC-4761 Type V–VII) vias can be allowed separately.",
      fields:[B("allowed","Allow vias under SMD pads",false),B("allowFilled","Allow filled and capped vias (IPC-4761 V–VII)",true)]},
    polygonConnect:{reads:["*"],category:"Plane",title:"Polygon Connect Style",altium:"PolygonConnect",
      help:"How a polygon pour joins pads and vias of its own net. Relief adds thermal spokes across an air gap; Direct pours over the pad; No Connect clears it. Auto (smart) decides per pad: vias, exposed pads and power or high-current pads connect directly; small passives (0201–0805) and through-hole pads get reliefs whose spokes are sized for the net current. As set on the polygon uses each polygon's Connect Style. Rows for through-hole pads, SMD pads and vias override the rule values.",
      fields:[C("style","Connect style",CONNECT,"polygon"),L("conductorWidth","Conductor width",.254),C("entries","Conductors",[[2,"2"],[4,"4"]],4),C("angle","Angle",[[90,"90°"],[45,"45°"]],90),
        L("airGap","Air gap",.254),{key:"minEntries",label:"Minimum connected spokes",kind:"integer",min:0,max:4,def:2},
        L("powerWidth","Auto: power net at preferred width",.5),{key:"tempRise",label:"Auto: temperature rise (°C)",kind:"integer",min:1,max:100,def:10},
        {key:"kinds",label:"Per object kind",kind:"connectTable",def:{}}]},
    annularRing:{reads:["*"],category:"Manufacturing",title:"Minimum Annular Ring",altium:"MinimumAnnularRing",help:"Copper remaining around plated holes in vias and pads.",fields:[L("min","Minimum annular ring",.1)]},
    holeSize:{reads:["*"],category:"Manufacturing",title:"Hole Size",altium:"HoleSize",help:"Drill diameter limits for vias and pads.",
      fields:[L("min","Min hole size",.025),L("max","Max hole size",6.35,{optional:true})],ranges:[["min","max"]]},
    holeToHole:{reads:["*"],category:"Manufacturing",title:"Hole To Hole Clearance",altium:"HoleToHoleClearance",help:"Edge-to-edge gap between drilled holes, whatever their nets.",fields:[L("gap","Hole to hole clearance",.254),{...B("allowStackedMicrovias","Allow stacked microvias",true),optional:true,omitNull:true,def:null}]},
    // hdi-rules: drill pairs and HDI vias (viastack.js WaffleViaStack.hdi.drc; Design › HDI via setup…).
    layerPairs:{reads:["*"],category:"Manufacturing",title:"Layer Pairs",altium:"LayerPairs",help:"Via spans must be drill pairs of the layer stack (Layer Stack Manager › Via Types) and, with an HDI build-up, spans its lamination sequence can drill.",fields:[B("enforce","Enforce layer pairs settings",true)]},
    hdiVias:{reads:["*"],category:"Manufacturing",title:"HDI Vias",altium:"HDIVias",help:"Aspect ratio of mechanical and laser vias from the layer stack, stacked microvia count, staggered microvia pitch, skip and controlled-depth vias, and via-in-pad filling (IPC-4761 Type V–VII).",
      fields:[C("maxAspect","Max aspect ratio",[[6,"6:1"],[8,"8:1"],[10,"10:1"],[12,"12:1"],[15,"15:1"],[20,"20:1"]],10),C("microviaAspect","Max microvia aspect ratio",[[.5,"0.5:1"],[.6,"0.6:1"],[.75,"0.75:1"],[.8,"0.8:1"],[1,"1:1"],[1.2,"1.2:1"]],1),
        I("maxStacked","Max stacked microvias",2,1,12),L("minStagger","Min staggered microvia pitch",.25),B("requireFill","Via-in-pad must be filled (IPC-4761 V–VII)",true),B("allowSkip","Allow skip vias",true),B("allowDepth","Allow controlled-depth blind vias",false)]},
    boardOutlineClearance:{reads:["*","legend"],category:"Manufacturing",title:"Board Outline Clearance",altium:"BoardOutlineClearance",
      help:"Gap to the board edge, including cutouts. Objects outside the board or inside a cutout measure 0. Checks copper by default. Altium board outline rules can also include overlay ink.",
      fields:[L("gap","Board outline clearance",.25),{...B("includeOverlay","Include overlay ink",false),optional:true,omitNull:true,def:null}]},
    silkToMask:{reads:["silk","legend","openings"],category:"Manufacturing",title:"Silk To Solder Mask Clearance",altium:"SilkToSolderMaskClearance",help:"Gap from printed overlay artwork to either the pad mask opening or the exposed pad copper on the same side.",fields:[L("gap","Silk to mask clearance",.1),{...B("exposedCopper","Measure to exposed copper",false),optional:true,omitNull:true,def:null}]},
    silkToSilk:{reads:["silk"],category:"Manufacturing",title:"Silk To Silk Clearance",altium:"SilkToSilkClearance",help:"Gap between overlay lines of different components. Overlay text is not checked.",fields:[L("gap","Silk to silk clearance",.1)]},
    length:{reads:["*"],category:"High Speed",title:"Length",altium:"Length",help:"Routed length of each net: track lengths plus via heights when the board thickness is known.",
      fields:[L("min","Min length",0),L("max","Max length",100,{optional:true,upper:MAX_ALTIUM_LENGTH})],ranges:[["min","max"]]},
    matchedLengths:{reads:["*"],category:"High Speed",title:"Matched Lengths",altium:"MatchedLengths",help:"Nets in scope must be within the tolerance of the longest net in the group. Scope it to a net class or differential pair class.",
      fields:[L("tolerance","Tolerance",.254),{key:"withinPair",label:"Check pairs within the pair (intra-pair skew)",kind:"bool",def:false},L("pairTolerance","Intra-pair tolerance",.127)]},
    returnPathVia:{reads:["*"],category:"High Speed",title:"Return Path Vias",altium:"ReturnPathVias",two:true,
      help:"Signal vias (first scope) that change reference planes need a via of a reference net (second scope; All means the ground nets) within the distance. Tools → Stitching → Return Path Vias adds the missing ones.",
      fields:[L("distance","Max distance to a return via",1)]},
    delay:{reads:["*"],category:"High Speed",title:"Propagation Delay",altium:"PropagationDelay",help:"Propagation delay of each net in picoseconds, from the layer stack: per-layer effective dielectric constant for tracks, vias as barrel plus pad capacitance (timing-vision.js). Allegro Propagation Delay.",
      fields:[{key:"min",label:"Min delay (ps)",kind:"ps",def:0},{key:"max",label:"Max delay (ps)",kind:"ps",def:null,optional:true}],ranges:[["min","max"]]},
    matchedDelays:{reads:["*"],category:"High Speed",title:"Matched Delays",altium:"MatchedDelays",help:"Nets in scope must arrive within the tolerance (ps) of the slowest net in the group; pairs within the pair tolerance of each other (phase). Allegro Relative Propagation Delay.",
      fields:[{key:"tolerance",label:"Tolerance (ps)",kind:"ps",def:5},{key:"withinPair",label:"Check pairs within the pair (phase skew)",kind:"bool",def:false},{key:"pairTolerance",label:"Intra-pair tolerance (ps)",kind:"ps",def:1}]},
    relativeDelay:{reads:["*"],category:"High Speed",title:"Relative Delay",altium:"RelativeDelay",two:true,help:"Propagation delay of signals in the first scope relative to a reference class in the second scope (delay - refDelay in [minOffset, maxOffset] ps). Use for DDR address/command or data lanes relative to clock.",
      fields:[{key:"minOffset",label:"Min offset (ps)",kind:"ps",signed:true,def:-25},{key:"maxOffset",label:"Max offset (ps)",kind:"ps",signed:true,def:25},
        C("reference","Reference delay",[["max","Slowest in reference class"],["min","Fastest in reference class"],["mean","Average of reference class"]],"max")],
      ranges:[["minOffset","maxOffset"]]},
    // hs-rules: Parallel Segment (parallel-segment.js) and Return Path (return-path.js).
    parallelSegment:{reads:["*"],category:"High Speed",title:"Parallel Segment",altium:"ParallelSegment",two:true,help:"Crosstalk screening: track segments of different nets (first and second scope) that run parallel closer than the parallel gap may do so for at most the parallel limit. Same layer, or broadside on adjacent copper layers. Per segment pair, or summed per net pair. Not a simulation: Tools › Signal integrity estimates the coupled noise.",
      fields:[L("gap","Parallel gap",.25),L("limit","Parallel limit",5),C("layers","Layer checking",[["same","Same layer"],["adjacent","Adjacent layers"],["both","Same and adjacent layers"]],"same"),B("accumulate","Sum per net pair",false)]},
    returnPath:{reads:["*"],category:"High Speed",title:"Return Path",altium:"ReturnPath",help:"Reference plane continuity under high-speed tracks, from the layer stack and the copper on the reference layers (si.js): voids and gaps under the track, crossings of a plane split, and layer changes whose references differ without a stitching via (same reference net) or stitching capacitor (different nets) nearby. Each violation suggests a fix.",
      fields:[B("voids","Voids under the track",true),B("splits","Plane split crossings",true),B("layerChange","Layer changes need stitching",true),L("distance","Max distance to a stitching via",1),L("capDistance","Max distance to a stitching capacitor",5),L("minVoid","Ignore voids shorter than",.1)]},
    viaStub:{reads:["*"],category:"High Speed",title:"Max Via Stub Length",altium:"MaxViaStubLength",help:"Unused via barrel beyond the first or last copper layer the via connects to, from the layer stack (Tools → Via stub report). Back-drilled vias count their remaining stub.",fields:[L("max","Max stub length",.25)]},
    dfaSpacing:{reads:["*"],category:"Placement",title:"DFA Spacing",altium:"DFASpacing",help:"Design for assembly: the gap between two components by package type pair (0402–0402, BGA–any …), body to body or courtyard to courtyard. Parts on opposite sides are not checked unless one is through-hole or Sides is Both. Edit the matrix in Design → Constraint manager → DFA (dfa.js).",
      fields:[{key:"matrix",label:"Package spacing matrix",kind:"dfaMatrix",types:["0201","0402","0603","0805","1206","melf","sod","sot","soic","qfp","qfn","bga","tht","connector","other"],def:[{a:"0201",b:"0201",gap:.15},{a:"0402",b:"0402",gap:.2},{a:"0603",b:"0603",gap:.25},{a:"0805",b:"0805",gap:.3},{a:"0402",b:"0603",gap:.25},{a:"soic",b:"any",gap:.4},{a:"qfp",b:"any",gap:.5},{a:"qfn",b:"any",gap:.5},{a:"bga",b:"any",gap:1},{a:"tht",b:"any",gap:.8},{a:"connector",b:"any",gap:1}]},L("defaultGap","Default gap",.25),C("measure","Measure",[["body","Body to body"],["courtyard","Courtyard to courtyard"]],"body"),C("sides","Sides",[["same","Same side (through-hole: both)"],["both","Both sides"]],"same")]},
    // Component clearance (collision-3d.js): 3D bodies and STEP meshes, flat and in the rigid-flex fold, including enclosure checks.
    componentClearance:{reads:["*"],category:"Placement",title:"Component Clearance",altium:"ComponentClearance",two:true,help:"Gap between component 3D bodies: generated bodies (body or courtyard outline at the part height) and embedded STEP models (their triangulated STEP geometry). Two bodies violate when they are closer than the horizontal clearance and closer than the vertical clearance. On rigid-flex boards the check also runs fully folded, including bodies against the folded board and any attached or embedded MCAD enclosure. The 3D view shows collisions (View › Collisions).",
      fields:[L("gap","Minimum horizontal clearance",.254),L("vertical","Vertical clearance",.254,{upper:MAX_ALTIUM_LENGTH}),C("mode","Check mode",[["bodies","3D bodies"],["boxes","Bounding boxes"],["authored","Authored Altium body geometry"]],"bodies"),{...B("skipMissingBody","Exclude components without a 3D body",false),optional:true,omitNull:true,def:null},C("fold","Rigid-flex fold state",[["both","Flat and folded"],["flat","Flat"],["folded","Folded"]],"both"),B("board","Bodies against the folded board",true),{...B("enclosure","Check against enclosure",true),optional:true,omitNull:true,def:null},{...L("enclosureGap","Enclosure clearance",null,{optional:true,omitNull:true})}]},
    // Rigid-flex (rigid-flex.js). Checked only on boards with regions or substacks.
    flexLayers:{reads:["*"],category:"Rigid-Flex",title:"Region Layer Availability",altium:"RegionLayers",help:"Copper, vias and pads on a copper layer that the board region's substack does not have.",fields:[]},
    flexVias:{reads:["*"],category:"Rigid-Flex",title:"Flex Via Keepout",altium:"FlexViaKeepout",help:"Vias and plated holes inside flex regions, and closer than the keepout to a bend zone.",
      fields:[B("allowInFlex","Allow vias in flex regions",false),L("bendKeepout","Keepout from bend zones",1)]},
    bendKeepout:{reads:["*"],category:"Rigid-Flex",title:"Bend Zone Components",altium:"BendZoneKeepout",help:"Pads and components inside a bend zone or within the keepout of it.",fields:[L("keepout","Keepout",.5)]},
    bendCrossing:{reads:["*"],category:"Rigid-Flex",title:"Bend Line Crossing",altium:"BendLineCrossing",help:"Tracks must cross bend lines perpendicular within the tolerance. Corners at or above the corner angle in flex regions are reported as warnings: prefer curved routing.",
      fields:[I("tolerance","Perpendicular tolerance (°)",10,0,89),I("cornerAngle","Warn on corners from (°, 0 = off)",30,0,180)]},
    bendRadius:{reads:["*"],category:"Rigid-Flex",title:"Minimum Bend Radius",altium:"MinimumBendRadius",help:"IPC-2223 (Rev. C/D guideline table) bend ratio: bend radius at least N times the finished flex thickness, by copper layer count and static or dynamic flexing. Dynamic defaults 100x/150x/200x; dynamic multilayer flex is not recommended.",
      fields:[I("static1","Static, 1 layer (×)",6),I("static2","Static, 2 layers (×)",10),I("staticMulti","Static, 3+ layers (×)",15),I("dynamic1","Dynamic, 1 layer (×)",100),I("dynamic2","Dynamic, 2 layers (×)",150),I("dynamicMulti","Dynamic, 3+ layers (×)",200)]},
    flexCopper:{reads:["*"],category:"Rigid-Flex",title:"Flex Copper Hatching",altium:"FlexCopperHatching",help:"Warns about solid polygon pours and plane layers in flex regions. Use the Hatched pour style there.",fields:[B("requireHatch","Require hatched copper in flex",true)]},
    stiffener:{reads:["*"],category:"Rigid-Flex",title:"Stiffener Placement",altium:"StiffenerPlacement",help:"Components on the same side as a stiffener, straddling a stiffener edge, or connectors and larger parts in flex without a stiffener behind them.",
      fields:[B("requireBacking","Require a stiffener behind connectors",true),I("minPads","…and parts with at least this many pads",6,1,10000)]},
    // Flex routing and construction (flex-drc.js).
    flexRouting:{reads:["*"],category:"Rigid-Flex",title:"Flex Routing",altium:"FlexRouting",help:"Teardrops where tracks meet pads and vias in flex regions; tracks on different flex copper layers staggered rather than stacked (I-beam); no track ends or width changes inside bend zones.",
      fields:[B("requireTeardrops","Require teardrops in flex",true),B("staggerLayers","Warn on stacked traces (I-beam)",true),L("minStackRun","Stacked length allowed",.5),B("bendTermination","Warn on track ends in bend zones",true)]},
    flexBuild:{reads:["*"],category:"Rigid-Flex",title:"Flex Construction",altium:"FlexConstruction",help:"Bend zones keep the transition distance from rigid regions and the gap from stiffeners, do not overlap, and cut across their flex region; coverlay webs between pad openings (pads grown by the coverlay expansion) are at least the minimum web.",
      fields:[L("transition","Bend zone to rigid region",1.5),L("stiffenerGap","Bend zone to stiffener",1),L("coverlayExpansion","Coverlay opening expansion",.1),L("minWeb","Minimum coverlay web",.25)]}
  };
  const RIGID_FLEX=new Set(["flexLayers","flexVias","bendKeepout","bendCrossing","bendRadius","flexCopper","stiffener","flexRouting","flexBuild"]);
  const ORDER=Object.keys(TYPES);
  // Rule types the design rule check enforces. The others are stored for routing, fanout and fabrication tools.
  const CHECKED=new Set(ORDER.filter(t=>!["routingTopology","routingPriority","routingCorners","fanoutControl","solderMask","pasteMask","supplyNets"].includes(t)));
  // Net-wide checks stay in batch DRC; unrouted connections show as ratsnest, not markers.
  const NET_SCOPED_TYPES=Object.freeze(["unrouted","length","matchedLengths","delay","matchedDelays","relativeDelay","viaCount","smtToPlane","fabricationTestpointUsage","assemblyTestpointUsage"]);
  const NET_SCOPED_SET=new Set(NET_SCOPED_TYPES);
  const NET_WIDE=new Set(["unrouted","modifiedPolygon","length","matchedLengths","delay","matchedDelays","relativeDelay","componentClearance","viaCount","smtToPlane","fabricationTestpointUsage","assemblyTestpointUsage"]);
  // Checks that only run in batch DRC (not online while editing).
  const BATCH_ONLY=new Set([...NET_WIDE,"routingTopology","roomDefinition"]);
  // Built-in board checks governed by doc.ruleCheckSelection alongside authored rule types.
  const BUILTIN_CHECKS=[
    {type:"netAntennae",title:"Net Antennae",category:"Built-in Checks",help:"Track ends that connect to nothing of their net (stubs)."},
    {type:"courtyard",title:"Missing Courtyard",category:"Built-in Checks",help:"Placed footprints without a courtyard outline."},
    {type:"roomDefinition",title:"Room Definition",category:"Built-in Checks",help:"Components assigned to a room must lie inside it."}
  ];
  const isCheckableType=t=>CHECKED.has(t)||t==="routingTopology";
  const CHECKABLE_TYPES=ORDER.filter(isCheckableType);
  const ALL_CHECK_TYPES=[...CHECKABLE_TYPES,...BUILTIN_CHECKS.map(c=>c.type)];
  const CATEGORIES=["Electrical","Routing","Mask","Plane","Manufacturing","High Speed","Signal Integrity","Rigid-Flex","Placement"];
  const LEGACY=[["clearance","clearance","gap"],["width","trackWidth","min"],["viaStyle","viaDrill","holeMin"]];
  const SCOPE_KINDS=[["all","All"],["net","Net"],["netclass","Net class"],["diffpair","Differential pair"],["diffpairclass","Differential pair class"],["layer","Layer"],["component","Component"],["componentclass","Component class"],["signal","Signal"],["tag","Tag"]];
  const FANOUT_DEFAULTS=[["Fanout_BGA","bga","auto","alternating","centered"],["Fanout_LCC","lcc","staggeredOut","alternating","close"],
    ["Fanout_SOIC","soic","inline","alternating","close"],["Fanout_Small","small","auto","outThenIn","close"],["Fanout_Default","default","auto","alternating","close"]];

  function make(type,name,props={}){
    const t=TYPES[type],r={id:props.id??newId(),type,name:name||t.altium,comment:"",enabled:true,priority:1,scope:globalThis.WaffleDesignQueryRecord.selector("all")};
    if(t.two)r.scope2=globalThis.WaffleDesignQueryRecord.selector("all");
    for(const f of t.fields)r[f.key]=Array.isArray(f.def)?[...f.def]:plain(f.def)?{...f.def}:f.def;
    return Object.assign(r,props);
  }
  // Puts r at a priority among its type's rules, 1 (the highest, as Altium gives a new
  // rule) unless given, and renumbers them. The rules editor and MCP add rules here.
  function placeRule(list,r,position=1){
    const same=list.filter(x=>x.type===r.type&&x!==r).sort((a,b)=>a.priority-b.priority);
    same.splice(Math.max(0,Math.min(same.length,position-1)),0,r);
    if(!list.includes(r))list.push(r);
    same.forEach((x,i)=>x.priority=i+1);
    return r;
  }
  // The active rules of r's type tried before it, and the rule that decides r's whole
  // scope: r when none comes first, else one before it that matches every object, else null.
  function precedence(set,r){
    const all=x=>globalThis.WaffleDesignQueryRecord.isAll(x.scope)&&(!x.scope2||globalThis.WaffleDesignQueryRecord.isAll(x.scope2));
    const before=set.list.filter(x=>x.type===r.type&&x!==r&&x.priority<r.priority&&ruleActive(set,x)).sort((a,b)=>a.priority-b.priority);
    return {before,winner:before.length?before.find(all)??null:r};
  }
  // Rule types without rules here start empty, as in Altium.
  function standard(type){
    if(type==="fanoutControl")return FANOUT_DEFAULTS.map(([name,pkg,style,direction,via],i)=>make(type,name,{id:type+"-"+(i+1),priority:i+1,package:pkg,style,direction,viaPlacement:via}));
    if(type==="fabricationTestpoint"||type==="fabricationTestpointUsage"||type==="assemblyTestpoint"||type==="assemblyTestpointUsage"||type==="sameNetClearance"||type==="solderMaskSliver"||type==="smtToCorner"||type==="smtToPlane"||type==="smtNeckDown"||type==="viaCount"||type==="acuteAngle"||type==="viasUnderSmd"||type==="componentHeight"||type==="modifiedPolygon"||type==="supplyNets"||type==="parallelSegment"||type==="returnPath"||type==="length"||type==="matchedLengths"||type==="delay"||type==="matchedDelays"||type==="relativeDelay"||type==="returnPathVia"||type==="boardOutlineClearance"||type==="viaStub"||type==="layerPairs"||type==="hdiVias"||type==="dfaSpacing"||type==="zClearance"||type==="componentClearance"||type==="currentCapacity"||type==="creepage")return [];
    return [make(type,null,{id:type+"-1"})];
  }

  // ---------------------------------------------------------------- version 2 validation
  const validName=(s,max=512)=>typeof s==="string" && !!s.trim() && s===s.trim() && s.length<=max;
  function validScope(s,options){
    const records=globalThis.WaffleDesignQueryRecord;
    return records.valid(s,options)||(options?.allowFuture&&records.isFuture(s));
  }
  function checkLength(f,v,where){
    if(v===null||v===undefined){if(f.optional)return;fail(where+" requires a value.");}
    if(typeof v!=="number"||!Number.isFinite(v))fail(where+" must be a number.");
    const upper=f.upper??MAX_LENGTH;
    if(f.signed?Math.abs(v)>100:(v<0||v>upper))fail(where+(f.signed?" must be between -100 and 100 mm.":" must be between 0 and "+upper+" mm."));
  }
  const layerValueKey=(type,key)=>type==="width"?WIDTH_LAYER_VALUES[key]:key;
  function checkRanges(r){
    const t=TYPES[r.type],label=k=>t.fields.find(f=>f.key===k)?.label||k;
    const check=(values,where)=>{for(const group of t.ranges||[]){let prev=null,prevKey=null;
      for(const k of group){const v=values[k];if(v==null)continue;
        if(prev!=null&&v+EPS<prev)fail(where+": "+label(k)+" must not be less than "+label(prevKey)+".");prev=v;prevKey=k;}}};
    check(r,r.name);
    // Layer rows are checked with inherited limits; an inherited preferred value is advisory only.
    if(r.type==="width"||r.type==="diffPairsRouting")for(const [layer,row] of Object.entries(r.layers||{})){
      const values={...r,preferred:null,widthPreferred:null,gapPreferred:null};
      for(const [key,value] of Object.entries(row))values[layerValueKey(r.type,key)]=value;
      check(values,r.name+" · "+layer);
    }
  }
  function checkField(f,v,where,type){
    if(f.kind==="ps"){if(v===null||v===undefined){if(f.optional)return;fail(where+" requires a value.");}if(typeof v!=="number"||!Number.isFinite(v)||(f.signed?Math.abs(v)>1e6:(v<0||v>1e6)))fail(where+(f.signed?" must be a delay from -1000000 to 1000000 ps.":" must be a delay from 0 to 1000000 ps."));return;}
    if(f.kind==="volts"){if(!Number.isFinite(v))fail(where+" requires a finite voltage.");return;}
    if(f.kind==="amps"){if(typeof v!=="number"||!Number.isFinite(v)||v<0||v>1000)fail(where+" must be a current from 0 to 1000 A.");return;}
    if(f.kind==="length")return checkLength(f,v,where);
    if(f.kind==="bool"){if(v==null&&f.optional)return;if(typeof v!=="boolean")fail(where+" must be on or off.");return;}
    if(f.kind==="choice"){if(!f.options.some(([k])=>k===v))fail(where+" has an unknown value.");return;}
    if(f.kind==="integer"){if(!Number.isInteger(v)||v<f.min||v>f.max)fail(where+" must be a whole number from "+f.min+" to "+f.max+".");return;}
    if(f.kind==="profile"){if(v!=null&&!validName(v,128))fail(where+" must name an impedance profile.");return;}
    if(f.kind==="layers"){if(!Array.isArray(v)||v.length>64||v.some(x=>!validName(x,64))||new Set(v).size!==v.length)fail(where+" must list layer names.");return;}
    if(f.kind==="clearanceMatrix"){
      if(v==null)return;
      if(!plain(v)||Object.keys(v).length>CLEAR_PAIRS.length)fail(where+" must map object kind pairs to gaps.");
      for(const [k,g] of Object.entries(v)){
        if(!CLEAR_PAIR_SET.has(k))fail(where+" has an unknown object kind pair "+k+".");
        if(typeof g!=="number"||!Number.isFinite(g)||g<0||g>MAX_LENGTH)fail(where+" · "+k+" must be between 0 and 1000 mm.");
      }
      return;
    }
    if(f.kind==="dfaMatrix"){if(!Array.isArray(v)||v.length>400||v.some(e=>!plain(e)||Object.keys(e).some(k=>!["a","b","gap"].includes(k))||![e.a,e.b].every(t=>t==="any"||f.types.includes(t))||typeof e.gap!=="number"||!(e.gap>=0)||e.gap>100))fail(where+" must list package type pairs with a gap from 0 to 100 mm.");return;}
    if(f.kind==="connectTable"){
      if(!plain(v))fail(where+" must map object kinds to values.");
      const fields=TYPES.polygonConnect.fields;
      for(const [kind,row] of Object.entries(v)){
        if(!CONNECT_KINDS.some(([k])=>k===kind)||!plain(row)||Object.keys(row).some(k=>!CONNECT_KEYS.includes(k)))fail(where+" has an invalid row.");
        for(const k of Object.keys(row))checkField(fields.find(x=>x.key===k),row[k],where+" · "+kind);
      }
      return;
    }
    if(v==null&&f.optional)return;
    if(!plain(v)||Object.keys(v).length>64)fail(where+" must map layer names to values.");
    for(const [layer,row] of Object.entries(v)){
      if(!validName(layer,64)||!plain(row)||Object.keys(row).some(k=>!f.keys.includes(k)))fail(where+" has an invalid layer row.");
      for(const k of Object.keys(row))checkLength(TYPES[type].fields.find(f=>f.key===layerValueKey(type,k)),row[k],where+" · "+layer);
    }
  }
  function checkRule(r,ids,names,scopeOptions){
    if(!plain(r)||typeof r.type!=="string"||!own(TYPES,r.type))fail("A rule has an unknown type.");
    const t=TYPES[r.type],allowed=new Set(["id","type","name","comment","enabled","priority","scope","set","presetKey",...(t.two?["scope2"]:[]),...t.fields.map(f=>f.key)]);
    for(const k of Object.keys(r))if(!allowed.has(k))fail("A "+t.title+" rule contains the unsupported setting "+k+".");
    if(typeof r.id!=="string"||!r.id||r.id.length>128||ids.has(r.id))fail("Each rule needs a unique identifier.");ids.add(r.id);
    if(!validName(r.name,128))fail("Each rule needs a name of up to 128 characters without leading or trailing spaces.");
    const lower=r.name.toLowerCase();if(names.has(lower))fail("Rule names must be unique. "+r.name+" is used twice.");names.add(lower);
    if(r.comment!==undefined&&(typeof r.comment!=="string"||r.comment.length>4000))fail(r.name+" has an invalid comment.");
    if(r.presetKey!==undefined&&!validName(r.presetKey,256))fail(r.name+" has an invalid preset key.");
    if(typeof r.enabled!=="boolean")fail(r.name+" must be enabled or disabled.");
    if(!Number.isInteger(r.priority)||r.priority<1||r.priority>100000)fail(r.name+" needs a whole-number priority.");
    if(!validScope(r.scope,scopeOptions)||t.two&&!validScope(r.scope2,scopeOptions))fail(r.name+" has an invalid scope.");
    for(const f of t.fields)checkField(f,r[f.key],r.name+" · "+f.label,r.type);
    checkRanges(r);
  }
  function checkClasses(classes,what){
    if(!plain(classes)||Object.keys(classes).length>2000)fail(what+" must map class names to members.");
    for(const [name,members] of Object.entries(classes)){
      if(!validName(name,128))fail("Each "+what.toLowerCase().replace(/es$/,"")+" needs a name.");
      if(!Array.isArray(members)||members.length>100000||members.some(n=>!validName(n))||new Set(members).size!==members.length)fail(name+" must list distinct names.");
    }
  }
  // Board rule sets (rule-groups.js, format 1.3): rules.ruleSets=[{name,enabled,description?}], rule.set names one;
  // rules without a set are in the Default set. Disabled sets are skipped by compile() and DRC.
  const DEFAULT_RULE_SET="Default",ruleSetOf=r=>r?.set||DEFAULT_RULE_SET;
  function disabledRuleSets(set){const off=new Set();for(const s of set?.ruleSets||[])if(s.enabled===false)off.add(String(s.name).toLowerCase());return off;}
  function ruleActive(set,r,off=disabledRuleSets(set)){return !!r.enabled&&!off.has(ruleSetOf(r).toLowerCase());}
  function checkRuleSets(rules){
    const sets=rules.ruleSets??[];if(!Array.isArray(sets)||sets.length>200)fail("Rule sets must be a list of up to 200.");
    const names=new Set();
    for(const s of sets){
      if(!plain(s)||Object.keys(s).some(k=>!["name","enabled","description"].includes(k))||!validName(s.name,128)||typeof s.enabled!=="boolean"||s.description!==undefined&&(typeof s.description!=="string"||s.description.length>4000))fail("Each rule set needs a name and an enabled state.");
      const k=s.name.toLowerCase();if(names.has(k))fail("Rule set names must be unique. "+s.name+" is used twice.");names.add(k);
    }
    for(const r of rules.list)if(r.set!==undefined&&(!validName(r.set,128)||!names.has(r.set.toLowerCase())&&r.set.toLowerCase()!=="default"))fail(r.name+" names the rule set "+r.set+", which the rules do not define.");
  }
  const V2_KEYS=["format","version","units","list","netClasses","diffPairs","diffPairClasses","netCurrents","classCurrents","defaults","nets","ruleSets"];
  function validateV2(rules,scopeOptions){
    if(Object.keys(rules).some(k=>!V2_KEYS.includes(k)))fail("This file contains unsupported rule settings.");
    if(!Array.isArray(rules.list)||rules.list.length>5000)fail("The rules file needs a list of rules.");
    const ids=new Set(),names=new Set();
    for(const r of rules.list)checkRule(r,ids,names,scopeOptions);
    if(rules.netClasses!==undefined)checkClasses(rules.netClasses,"Net classes");
    if(rules.diffPairs!==undefined){
      if(!Array.isArray(rules.diffPairs)||rules.diffPairs.length>20000)fail("Differential pairs must be a list.");
      const pairNames=new Set(),used=new Set();
      for(const p of rules.diffPairs){
        if(!plain(p)||Object.keys(p).some(k=>!["name","positive","negative"].includes(k))||!validName(p.name,128)||!validName(p.positive)||!validName(p.negative)||p.positive===p.negative)
          fail("Each differential pair needs a name and two different nets.");
        if(pairNames.has(p.name))fail("Differential pair names must be unique. "+p.name+" is used twice.");
        for(const n of [p.positive,p.negative]){if(used.has(n))fail("Net "+n+" belongs to more than one differential pair.");used.add(n);}
        pairNames.add(p.name);
      }
    }
    if(rules.diffPairClasses!==undefined)checkClasses(rules.diffPairClasses,"Differential pair classes");
    for(const key of ["netCurrents","classCurrents"])if(rules[key]!==undefined){
      if(!plain(rules[key])||Object.keys(rules[key]).length>100000)fail("Currents must map names to amperes.");
      for(const [name,a] of Object.entries(rules[key]))if(!validName(name)||typeof a!=="number"||!(a>0)||a>10000)fail("The current for "+name+" must be between 0 and 10000 A.");
    }
    if(rules.defaults!==undefined)checkGroup(rules.defaults,false);
    if(rules.nets!==undefined)checkNets(rules.nets);
    if(rules.ruleSets!==undefined||rules.list.some(r=>r.set!==undefined))checkRuleSets(rules);
    return rules;
  }
  // Forward compatibility (app/compat.js, docs/format-versioning.md). Only for rules in a file that claims a
  // newer minor format: WaffleCompat.upgrade calls this before validation. In place, it takes out what this
  // build can't read, so validation, the editor and DRC never see it, and returns what it took (or null) for
  // WaffleCompat.forSave to put back unchanged: unknown top-level settings {keys, order}; whole rules of an
  // unknown type, or that don't validate here once their unknown settings are taken out, as [index, rule];
  // unknown settings of the rules kept, by rule id {keys, order}; unknown keys of rule sets and differential
  // pairs, by name. In a file of this format or older, nothing is set aside: unknown data is still invalid.
  function setAside(rules){
    if(!plain(rules)||rules.format!=="atrium-rules"||rules.version!==2)return null;
    const rec=/** @type {any} */({}),split=(o,allowed)=>{const keys={};let n=0;for(const k of Object.keys(o))if(!allowed.has(k)){keys[k]=o[k];n++;}
      if(!n)return null;const order=Object.keys(o);for(const k in keys)delete o[k];return {keys,order};};
    const top=split(rules,new Set(V2_KEYS));if(top)Object.assign(rec,top);
    const entries=(/** @type {string} */key,/** @type {string[]} */allowed,/** @type {(e:any)=>string} */id)=>{
      if(!Array.isArray(rules[key]))return;const set=new Set(allowed);
      for(const e of rules[key]){if(!plain(e))continue;const x=split(e,set);if(x)((rec.entries||={})[key]||={})[id(e)]=x;}
    };
    entries("ruleSets",["name","enabled","description"],s=>String(s.name).toLowerCase());entries("diffPairs",["name","positive","negative"],p=>String(p.name));
    if(Array.isArray(rules.list)){
      const ids=new Set(),names=new Set(),kept=[];
      rules.list.forEach((r,i)=>{
        if(plain(r)&&typeof r.type==="string"&&own(TYPES,r.type)){
          const t=TYPES[r.type],copy={...r},x=split(copy,new Set(["id","type","name","comment","enabled","priority","scope","set","presetKey",...(t.two?["scope2"]:[]),...t.fields.map(f=>f.key)]));
          const i2=new Set(ids),n2=new Set(names);
          try{checkRule(copy,i2,n2);}catch{(rec.rules||=[]).push([i,r]);return;}
          i2.forEach(v=>ids.add(v));n2.forEach(v=>names.add(v));
          if(x){(rec.fields||={})[r.id]=x;for(const k in x.keys)delete r[k];}
          kept.push(r);
        }else (rec.rules||=[]).push([i,r]);
      });
      if(rec.rules)rules.list=kept;
    }
    return Object.keys(rec).length?rec:null;
  }
  function validate(rules,scopeOptions) {
    if(!plain(rules)||rules.format!=="atrium-rules"||rules.units!=="mm"||(rules.version!==1&&rules.version!==2))throw Error("Choose a Waffle rules file, version 1 or 2, in millimetres.");
    return rules.version===1?validateV1(rules):validateV2(rules,scopeOptions);
  }

  // ---------------------------------------------------------------- normalise and migrate
  function scopeCopy(scope){
    const records=globalThis.WaffleDesignQueryRecord;
    if(!plain(scope))fail("A design rule requires a native query scope.");
    // Temporary simple pickers supply structured selectors. The stored rule always owns a v1 source.
    if(own(scope,"languageVersion"))return records.copy(scope);
    if(scope.kind!=="query")return records.fromSelector(scope);
    // @ts-ignore: CommonJS loads the Filter adapter only for a transient Filter input.
    if(!globalThis.WaffleQueryExchange&&typeof require==="function")require("../query/query-exchange.js");
    const lowered=globalThis.WaffleQueryExchange?.fromClassic(scope.value);
    if(lowered?.ok)return lowered.scope;
    const diagnostic=lowered?.diagnostics?.[0];
    const error=Error(diagnostic?.message||"This filter expression could not be translated into a native rule scope.");
    if(diagnostic)Object.assign(error,{code:diagnostic.code,span:diagnostic.span});
    throw error;
  }
  function canonical(r){
    const t=TYPES[r.type],out={id:r.id,type:r.type,name:r.name,comment:r.comment||"",enabled:r.enabled,priority:r.priority,scope:scopeCopy(r.scope)};
    if(t.two)out.scope2=scopeCopy(r.scope2);
    if(r.set&&String(r.set).toLowerCase()!=="default")out.set=r.set;
    if(r.presetKey!==undefined)out.presetKey=r.presetKey;
    for(const f of t.fields){
      const v=r[f.key];
      if(f.omitNull&&v==null)continue;
      out[f.key]=v===undefined?(f.optional?null:Array.isArray(f.def)?[...f.def]:plain(f.def)?{...f.def}:f.def):Array.isArray(v)?[...v]:plain(v)?JSON.parse(JSON.stringify(v)):v;
    }
    if(r.label)Object.defineProperty(out,"label",{value:r.label,enumerable:false});
    return out;
  }
  function mirror(list){
    const summary={},nets={};
    for(const [type,key,field] of LEGACY){
      for(const r of list.filter(r=>r.type===type&&r.enabled).sort((a,b)=>a.priority-b.priority)){
        const v=r[field];
        const records=globalThis.WaffleDesignQueryRecord;
        if(typeof v!=="number"||!(v>0)||v>MAX_LENGTH||r.scope2&&!records.isAll(r.scope2))continue;
        const scope=records.toSelector(r.scope);
        if(scope?.kind==="all"){if(!own(summary,key))summary[key]=v;}
        else if(scope?.kind==="net"){const g=own(nets,scope.value)?nets[scope.value]:setOwn(nets,scope.value,{});if(!own(g,key))g[key]=v;}
      }
    }
    return {defaults:summary,nets};
  }
  const copyClasses=c=>{const out={};for(const [k,v] of Object.entries(c||{}))setOwn(out,k,[...v]);return out;};
  function normalize(set){
    const list=set.list.map((r,i)=>({r,i})).sort((a,b)=>ORDER.indexOf(a.r.type)-ORDER.indexOf(b.r.type)||a.r.priority-b.r.priority||a.i-b.i).map(x=>canonical(x.r));
    const counts={};for(const r of list)r.priority=counts[r.type]=(counts[r.type]||0)+1;
    const out={format:"atrium-rules",version:2,units:"mm",list};
    if(set.netClasses&&Object.keys(set.netClasses).length)out.netClasses=copyClasses(set.netClasses);
    if(set.diffPairs?.length)out.diffPairs=set.diffPairs.map(p=>({name:p.name,positive:p.positive,negative:p.negative}));
    if(set.diffPairClasses&&Object.keys(set.diffPairClasses).length)out.diffPairClasses=copyClasses(set.diffPairClasses);
    for(const key of ["netCurrents","classCurrents"])if(set[key]&&Object.keys(set[key]).length){out[key]={};for(const [k,v] of Object.entries(set[key]))setOwn(out[key],k,v);}
    if(set.ruleSets?.length||list.some(r=>r.set)){const rs=[],seen=new Map(),push=s=>{const k=String(s.name).toLowerCase();if(seen.has(k))return;const e={name:s.name,enabled:s.enabled!==false};if(s.description)e.description=s.description;seen.set(k,e);rs.push(e);};
      if(!(set.ruleSets||[]).some(s=>String(s.name).toLowerCase()==="default"))push({name:DEFAULT_RULE_SET,enabled:true});
      for(const s of set.ruleSets||[])push(s);for(const r of list)if(r.set){if(!seen.has(r.set.toLowerCase()))push({name:r.set,enabled:true});r.set=seen.get(r.set.toLowerCase()).name;}
      out.ruleSets=rs;}
    Object.assign(out,mirror(list));
    return out;
  }
  // Any valid rule set (or null) as a normalised version 2 set. Version 1 maps
  // exactly: clearance overrides are ordered by value so the larger of two
  // applicable minimums wins, as before; width and drill overrides precede
  // the board default.
  function migrate(input,labels){
    if(input==null)input=defaults();
    if(input.version!==1)return normalize(input);
    const d=input.defaults,nets=input.nets,list=[];
    const name=(net,base)=>labels?(net?net+" override":"Board default"):(net?base+"_"+net:base);
    const scope=net=>globalThis.WaffleDesignQueryRecord.selector(net?"net":"all",net);
    const overrides=key=>Object.keys(nets).filter(n=>own(nets[n],key)).sort(cmp).map(net=>({net,v:nets[net][key]}));
    const label=(r,net)=>{if(labels)r.label=name(net);return r;};
    [{net:"",v:d.clearance},...overrides("clearance")].sort((a,b)=>b.v-a.v||(a.net?0:1)-(b.net?0:1)||cmp(a.net,b.net))
      .forEach((e,i)=>list.push(label(make("clearance",name(e.net,"Clearance"),{id:"clearance-"+(i+1),priority:i+1,scope:scope(e.net),gap:e.v}),e.net)));
    [...overrides("trackWidth"),{net:"",v:d.trackWidth}].forEach((e,i)=>list.push(label(make("width",name(e.net,"Width"),{id:"width-"+(i+1),priority:i+1,scope:scope(e.net),min:e.v}),e.net)));
    [...overrides("viaDrill"),{net:"",v:d.viaDrill}].forEach((e,i)=>list.push(label(make("viaStyle",name(e.net,"RoutingVias"),{id:"viaStyle-"+(i+1),priority:i+1,scope:scope(e.net),holeMin:e.v}),e.net)));
    for(const type of ORDER)if(!LEGACY.some(([t])=>t===type))list.push(...standard(type));
    return normalize({list});
  }
  const create=()=>migrate(defaults());
  // Older presets used their template key as the saved ID.
  const presetRuleKey=r=>r.presetKey??(/^(?:fab|fp)-/.test(r.id)?r.id:undefined);
  // Plans may carry template keys as temporary IDs. Give new preset rules real
  // identities only when accepted, retaining IDs already used by this rule list.
  function materializePresetRules(set,previous){
    const known=new Set(previous?.list.map(r=>r.id));
    return {...set,list:set.list.map(r=>r.presetKey&&!known.has(r.id)?{...r,id:newId()}:r)};
  }
  // The neck-down length per end (mm) for a resolved Width or Differential Pairs Routing rule: its own, else its
  // impedance profile's neck.maxLength (stackup.js), else NECK_DEFAULT.
  function neckLength(board,rule){
    if(rule?.neckLength>0)return rule.neckLength;
    if(rule?.impedanceProfile&&board){try{const p=(globalThis.WaffleStackup?.impedanceProfiles?.(board)||[]).find(x=>x.id===rule.impedanceProfile||x.name===rule.impedanceProfile);if(p?.neck?.maxLength>=0)return p.neck.maxLength;}catch{/* no stack-up */}}
    return NECK_DEFAULT;
  }
  // A board's rules: its view of the project rule book (project-rules.js; memoised, never edit it in place).
  // A board outside any project (a scratch copy, a panel's flattened board) reads the rules it carries.
  const stored=(board,project)=>{const p=project??globalThis.WaffleSignals?.projectOf?.(board),P=globalThis.WaffleProjectRules;
    // A copy that carries rules of its own (a preview, a flattened panel board) reads them.
    if(board?.rules!=null&&!p?.documents?.includes(board))return board.rules;
    if(P&&p&&(!board||board.kind==="pcb"&&p.documents?.some(d=>d===board||d.id===board.id)))return P.forBoard(p,board||null);
    return board?.rules??null;};
  // A board's rules become `set` (one edit of the project rule book; class and pair keys go to the signal model).
  function store(board,project,set,extras){const P=globalThis.WaffleProjectRules,p=project??globalThis.WaffleSignals?.projectOf?.(board);
    if(!P||!p)throw Error("Open the design in a project to change its rules.");
    // normalize() drops empty class maps; a set that emptied them (the last class removed) still says so.
    const next=validate(normalize(migrate(set)));for(const k of P.CLASS_KEYS)if(set[k]!==undefined)next[k]=set[k];P.store(p,board||null,next,extras);}
  // The board's rules with the class and pair keys of the signal model (signals.js; its current view: spans can
  // move between saves), so readers of effective() see what DRC sees and editors of classes edit the model's.
  function effective(board,project){
    const set=migrate(stored(board,project)),S=globalThis.WaffleSignals,p=project??S?.projectOf?.(board);
    if(!S?.model||!p)return set;
    if(board&&(board.kind&&board.kind!=="pcb"||!p.documents?.includes(board)))return set;
    const L=S.model(p,board||null).legacy();
    for(const k of ["netClasses","diffPairs","diffPairClasses"]){const v=L[k];if(Array.isArray(v)?v.length:Object.keys(v).length)set[k]=JSON.parse(JSON.stringify(v));else delete set[k];}
    return set;
  }

  // ---------------------------------------------------------------- layers, scopes and compiled rules
  const copperIndex=name=>{
    const i=globalThis.WafflePCBAppearance.index(name);return i<0?null:i;
  };
  const layerLabel=l=>globalThis.WafflePCBAppearance?.name?.(l)||l;
  function sideSpan(layer,physicalOnly=false){
    if(layer==null||layer==="Multi")return [0,127];
    const n=copperIndex(layer);if(n!=null)return [n,n];
    if(physicalOnly)return null;
    if(/^top|^silk$/i.test(layer))return [0,0];if(/^bottom/i.test(layer))return [127,127];
    return null;
  }
  const quote=v=>"'"+String(v).replace(/'/g,"''")+"'";
  function scopeQuery(s){
    if(typeof s?.source==="string")return s.source;
    if(s.kind==="query")return s.value;
    return {all:()=>"All",net:()=>"InNet("+quote(s.value)+")",netclass:()=>"InNetClass("+quote(s.value)+")",diffpair:()=>"InDifferentialPair("+quote(s.value)+")",signal:()=>"InSignal("+quote(s.value)+")",tag:()=>"HasTag("+quote(s.value)+")",
      xsignal:()=>"InxSignal("+quote(s.value)+")",xsignalclass:()=>"InxSignalClass("+quote(s.value)+")",diffpairclass:()=>"InDifferentialPairClass("+quote(s.value)+")",layer:()=>"OnLayer("+quote(layerLabel(s.value))+")",component:()=>"InComponent("+quote(s.value)+")",componentclass:()=>"InComponentClass("+quote(s.value)+")"}[s.kind]();
  }
  // Objects passed to matchers: {net, pair?, span?:[lo,hi], layer?}.
  // Signals (signals.js, format 1.4): with a signals store, net classes, pairs and pair classes come from
  // the signal model (spans, stages, tags) when the rules being compiled carry the board's current mirror;
  // a rules copy with other class keys (an editor's working copy) keeps its own.
  function signalEnv(set,cx){
    const S=globalThis.WaffleSignals,doc=cx?.doc;
    if(!S?.scopeEnv||(!doc&&!cx?.project)||doc?.kind&&doc.kind!=="pcb")return null;
    let env=null;try{env=S.scopeEnv(doc||null,cx.project,cx?.store?{store:cx.store}:undefined);}catch{env=null;}
    if(!env)return null;
    // The board's own stored rules: the model. Rules handed in (an editor's working copy, a rule set) use the
    // model when they carry the board's stored mirror or the model's current view (effective()).
    if(!cx.explicit)return env;
    const proj=cx.project||S.projectOf(doc),strip=x=>JSON.stringify(S.canonicalLegacy({netClasses:x.netClasses||{},diffPairs:x.diffPairs||[],diffPairClasses:x.diffPairClasses||{}}));
    const mine=strip(set);
    return (doc&&mine===strip(S.legacyOf(doc,proj)))||mine===strip(env.model.legacy())?env:null;
  }
  const netSubject = net => ({kind:"net",name:net,net});
  const NET_TIMING_RULES = new Set(["length","delay","matchedLengths","matchedDelays","relativeDelay"]);
  const allScope = s => !s || s.kind === "all" || globalThis.WaffleDesignQueryRecord?.isAll(s) === true;
  // A board run or a sheet run owns one context. Both sides, coverage and every
  // candidate reuse its compiled closures; a Working Copy never shares its class
  // membership with another board or revision.
  function scopePlans(makeContext) {
    const plans = new Map(), all = {matches:() => true,test:() => true, dependencies:[]};
    let context;
    return scope => {
      if (allScope(scope)) return {plan:all, diagnostics:[]};
      const key = JSON.stringify(scope);
      if (plans.has(key)) return plans.get(key);
      // @ts-ignore CommonJS entry point. Browser and worker loaders declare the compiler.
      if (!globalThis.WaffleDesignQuery && typeof module !== "undefined" && typeof require === "function") require("../query/design-query.js");
      const Q = globalThis.WaffleDesignQuery;
      let result, unavailable=false;
      if (scope.kind === "query") {
        // @ts-ignore CommonJS entry point. Browser and worker loaders declare the translator.
        if (!globalThis.WaffleQueryExchange && typeof module !== "undefined" && typeof require === "function") require("../query/query-exchange.js");
        const exchange = globalThis.WaffleQueryExchange;
        const translated = exchange?.fromClassic(scope.value);
        unavailable = !exchange || (!!translated?.ok && !Q);
        result = translated?.ok && Q ? Q.compile(translated.scope, context ??= makeContext(Q)) : translated;
      } else {
        const record = scope.languageVersion !== undefined ? scope : globalThis.WaffleDesignQueryRecord?.fromSelector(scope);
        unavailable = !Q;
        if (Q && record) result = Q.compile(record, context ??= makeContext(Q));
      }
      const entry = result?.ok && result.plan ? {plan:result.plan, diagnostics:[]} : {plan:null,
        unavailable,
        diagnostics:result?.diagnostics?.length ? result.diagnostics : [{message:"The rule scope could not be compiled.", span:[0,(scope.source || "").length]}]};
      plans.set(key, entry);
      return entry;
    };
  }
  const PART_RELATIONS = new Set(["relation:componentclass","relation:xsignal","relation:xsignalclass","relation:signal","relation:tag"]);
  // Scope relations and fields by what they read (compile().members). A member relation tests a named
  // set of nets or components; an own relation or field reads the object alone; a variant field can
  // differ between the rule subjects of one object (a via on one layer, a pad's hole).
  const MEMBER_RELATIONS = new Set(["netclass","diffpair","diffpairclass","signal","tag","xsignal","xsignalclass","componentclass"]);
  const OWN_RELATIONS = new Set(["net","layer","component","pad","polygon","sheet"]);
  const SIGNAL_FIELDS = new Set(["signal","signal.name","polarity","paired"]);
  const VARIANT_FIELDS = new Set(["layer","layer.name","side"]);
  const NET_NAME_FIELDS = new Set(["net","net.name","hasnet"]), DESIGNATOR_FIELDS = new Set(["component","component.designator","designator","ref"]);
  const OWN_FIELDS = new Set(["kind","layer","layer.name","net","net.name","component","component.designator","designator","ref","side","pin","pin.number",
    "hole","holesize","holediameter","drill","throughhole","smd","hasnet","inpolygon","teardrop","locked","fitted","dnp","diameter","width","height","length","room",
    "sheet","sheet.name"]);
  const needsMeasurement = plan => plan?.dependencies?.some(k=>k.startsWith("geometry:")||k.startsWith("rule:")||k==="field:length");
  // What a scope reads of its subject, by its plan's dependencies. netRead: the net alone (its name,
  // class, pair, signal or tag; a bound name, reference:, reads nothing of the subject). keyRead: what
  // a rule subject's key holds (compile() subjectKey): also its kind, layer, designator and component
  // class, and the signal fields of its net. Every other dependency (a geometry, a measurement, a rule
  // value, an xSignal, a room, a pad, a polygon, a sheet, any other field, a part type) reads more.
  const NET_READS = new Set(["field:net.name","field:net","relation:net","relation:netclass","relation:diffpair","relation:diffpairclass","relation:signal","relation:tag","kind:object"]);
  const KEY_READS = new Set([...NET_READS,"field:hasnet","field:hasNet","field:signal","field:signal.name","field:polarity","field:paired","derived:signals",
    "relation:layer","field:layer","field:layer.name","relation:component","relation:componentclass","field:component","field:component.designator","field:designator","field:ref"]);
  const PART_TYPE_KINDS = new Set(["kind:resistor","kind:capacitor","kind:inductor","kind:led"]);
  const netRead = k => k.startsWith("reference:") || NET_READS.has(k);
  const keyRead = k => netRead(k) || KEY_READS.has(k) || k.startsWith("kind:") && !PART_TYPE_KINDS.has(k);
  // Ordinary optional fields may be absent. Only a measurement the evaluated
  // condition actually needed makes a check incomplete.
  function scopeTest(plan,subject) {
    const answer=plan.test(subject);
    if(answer!=null)return answer;
    return plan.requiredMissing?.(subject) ? null : false;
  }
  function scopeDiagnostic(rule, side, diagnostic) {
    return {...diagnostic, ruleId:rule.id, ruleName:rule.name, type:rule.type, side,
      message:rule.name + " (" + (side === "scope2" ? "second scope" : "scope") + "): " + diagnostic.message};
  }
  function compile(set,cx){const CC=globalThis.WaffleComponentClasses,ccMap=()=>cx?.doc&&CC?(cx.cc??=CC.map(cx.doc,cx.project,cx?.store?{store:cx.store}:undefined)):new Map();
    set=designKeys(set,cx?.doc);
    const env=signalEnv(set,cx);
    const classes=env?env.classes:new Map(Object.entries(set.netClasses||{}).map(([k,v])=>[k,new Set(v)]));
    const pairs=env?env.pairs:new Map((set.diffPairs||[]).map(p=>[p.name,p])),pairOfNet=env?env.pairOfNet:new Map();
    if(!env)for(const p of pairs.values()){pairOfNet.set(p.positive,p);pairOfNet.set(p.negative,p);}
    const pairClasses=env?env.pairClasses:new Map(Object.entries(set.diffPairClasses||{}).map(([k,v])=>[k,new Set(v)]));
    const pairName=o=>o.pair||pairOfNet.get(o.net)?.name;
    // A diff signal's name covers all its stages (signals.js); a stage name only that stage.
    const pairOrSignal=(o,name)=>pairName(o)===name||!!env&&!!o.net&&env.signalOf(o.net)?.kind==="diff"&&env.signalOf(o.net).name===name;
    const project = cx?.project ?? globalThis.WaffleSignals?.projectOf?.(cx?.doc);
    const profiles = new Map(), byType = {}, diagnostics = [], dependencies = new Set();
    let clearanceReady=true;
    for (const type of ORDER) byType[type] = [];
    let lengths;
    let queryContext;
    const plans = scopePlans(Q => queryContext = Q.context(project, cx?.doc, {domain:"pcb", defs:cx?.defs,...(cx?.store&&{store:cx.store}),allowUnknown:true,
      // The public board-only rule API already has its document and library.
      // A project context supplies its own authority-partitioned geometry.
      geometry:!project && cx?.doc ? globalThis.WaffleDesignQueryGeometry?.create({doc:cx.doc,defs:cx.defs,journal:cx?.store||globalThis.WaffleUndoStore}) : undefined,
      resolveRef({family,name,binding}) {
        // A saved binding follows its stable ID, including through rename and
        // deletion. Only an ephemeral name may come from an unsaved rule set.
        if (binding?.target) return undefined;
        if (family === "netclass" && (classes.has(name) || name === "All Nets") ||
            family === "componentclass" && (ccMap().has(name) || name === "All Components") ||
            family === "diffpair" && pairs.has(name) ||
            family === "diffpairclass" && (pairClasses.has(name) || name === "All Differential Pairs") ||
            family === "tag" && (classes.has(name) || pairClasses.has(name))) return {target:{name}};
        return undefined;
      },
      relation(o,family,target) {
        const name = target.name;
        if (family === "netclass") return !!o.net && (classes.get(name)?.has(o.net) ?? name === "All Nets");
        if (family === "componentclass") return !!o.component && (ccMap().get(name)?.has(o.component) ?? name === "All Components");
        if (family === "diffpair") return pairOrSignal(o,name);
        if (family === "diffpairclass") return !!pairName(o) && (pairClasses.get(name)?.has(pairName(o)) ?? name === "All Differential Pairs");
        if (family === "signal" && !env && pairs.has(name)) return pairName(o) === name;
        if (family === "tag" && !env && (classes.has(name) || pairClasses.has(name))) return !!o.net && (!!classes.get(name)?.has(o.net) || !!pairClasses.get(name)?.has(pairName(o)));
        if (family === "layer" && o.span) {const n=copperIndex(name); if (n != null) return o.span[0] <= n && n <= o.span[1];}
        return undefined;
      },
      fieldValue(o,key) {
        const field=key.toLowerCase();
        // An edited rule book can have different pairs from the project's saved signal model.
        if (["signal","signal.name","polarity","paired"].includes(field)) {
          const signal=env?.signalOf(o.net),pair=pairOfNet.get(o.net);
          if (field==="paired") return !!(o.pair || pair || signal?.kind==="diff");
          if (field!=="polarity") return signal?.name ?? pair?.name ?? o.pair ?? null;
          const sign=signal?.polarity ?? (pair && pair.positive===o.net ? 1 : pair && pair.negative===o.net ? -1 : null);
          return sign===1 ? "+" : sign===-1 ? "-" : signal ? "" : null;
        }
        if (field !== "length" || o.kind !== "net") return undefined;
        if (Number.isFinite(o.length)) return o.length;
        // @ts-ignore CommonJS entry point. Browser and worker loaders declare the length engine.
        if (!globalThis.WaffleLength && typeof module !== "undefined" && typeof require === "function") require("../pcb-routing/length-tuning.js");
        const L = globalThis.WaffleLength;
        if (!L?.netLengths || !cx?.doc) return null;
        lengths ??= L.netLengths(cx.doc,cx.defs ?? new Map((project?.library||[]).map(d=>[d.id,d])));
        return lengths.get(o.net)?.length ?? null;
      },
      ruleValue(o,key) {
        if(key !== "MinWidth") return undefined;
        const r = first("width",o);
        if (!r) return null;
        const stack = o.stack ?? (o.at && globalThis.WaffleStackup?.stackAt?.(cx?.doc,o.at));
        return profileAt(r,o.layer,cx?.doc,profiles,stack)?.minWidth ?? widthAt(r,o.layer).min;
      }
    }));
    const never = () => false, matcher = s => plans(s).plan?.matches ?? never;
    const measurementIssues=new Map();
    function missing(rule,side,plan,o){
      const d=plan.requiredMissing?.(o);
      if(!d)return;
      const key=JSON.stringify([rule.id,side,d.code,d.span]);
      if(!measurementIssues.has(key))measurementIssues.set(key,{...scopeDiagnostic(rule,side,d),objectId:o.id});
    }
    function single(rule,side,p){
      if(!needsMeasurement(p))return p.matches;
      return o=>{const v=scopeTest(p,o);if(v===null)missing(rule,side,p,o);return v===true;};
    }
    const off=disabledRuleSets(set);
    for (const r of set.list) if (ruleActive(set,r,off)) {
      const a = plans(r.scope), b = r.scope2 && plans(r.scope2);
      if (r.type==="clearance" && (a.unavailable || b?.unavailable)) clearanceReady=false;
      const issues = [];
      for (const [side, entry] of [["scope",a],["scope2",b]]) if (entry) {
        for (const d of entry.diagnostics) issues.push(scopeDiagnostic(r,side,d));
        for (const k of entry.plan?.dependencies || []) {
          dependencies.add(k);
          if (r.type === "width" && k === "rule:MinWidth") issues.push(scopeDiagnostic(r,side,{code:"rule-cycle", message:"Dependency cycle: width scope → rule(MinWidth) → width scope."}));
        }
      }
      if (issues.length) {diagnostics.push(...issues); continue;}
      byType[r.type].push({...r,m1:single(r,"scope",a.plan),m2:b?single(r,"scope2",b.plan):null,scopePlan:a.plan,scope2Plan:b?.plan,measured:needsMeasurement(a.plan)||needsMeasurement(b?.plan)});
    }
    for(const t of ORDER)byType[t].sort((a,b)=>a.priority-b.priority);
    const extra=(r,o)=>r.type!=="fanoutControl"||r.package==="default"||r.package===(o.package||"default");
    // A type whose every scope reads only what a subject key holds (keyRead: never a measurement)
    // answers once per key, or per pair of keys, for as long as the compile stands: what the scopes
    // compare a key with (classes, pairs, signals, component classes) was read when it was compiled.
    // The key holds what the query context reads for those dependencies (design-query-context.js
    // kind, raw and layerRange): the kind the scopes see, the net, the pair, the layer and span, the
    // designator, the xSignal and the fanout package. A pad or via without a span is asked each time
    // (its layers come from its hole or its layer pair).
    // Each question (first, either, pair) keeps its own answers: either() tries both scopes both ways
    // round and pair() the scopes in order, so one pair key can have a different answer for each.
    const answers=new Map();
    function keyed(type,question){
      let m=answers.get(type);
      // (Scopes that read nothing, All, answer at once: a key would cost more than it saves.)
      if(m===undefined){
        const plans=byType[type].flatMap(r=>[r.scopePlan,r.scope2Plan]).filter(Boolean);
        answers.set(type,m=plans.some(p=>p.dependencies.length)&&plans.every(p=>p.dependencies.every(keyRead))?{first:new Map(),either:new Map(),pair:new Map()}:null);
      }
      return m&&m[question];
    }
    // The key holds each field a keyed scope reads, as its readers read it: the query context (its raw
    // fields: o.net, else item.net; the net row's name; a label's text; the layer, else item.layer)
    // and the relations above (o.net, o.pair, o.component, o.span) read different fields, so each is
    // held as it is, never one in place of another. Subjects with one key are one subject to them all.
    function subjectKey(o){
      const item=o.item||o,k=o.kind||item.kind,span=Array.isArray(o.span)?o.span:null;
      if(!span&&(k==="pad"||k==="via"))return null;
      const named=(v,field)=>v&&typeof v==="object"?"\u0003"+v[field]:v;
      // JSON keeps "" apart from an absent field (null and undefined are one: every reader takes both as absent).
      return JSON.stringify([queryContext?queryContext.kindOf(o):k,k,o.name,item.name,item.text,named(o.net,"name"),item.net,o.pair,o.layer,item.layer,span?.[0],span?.[1],
        named(o.component,"ref"),(o.part||item).ref,o.designator,item.designator,o.xSignal,o.package]);
    }
    const pairKey=(a,b)=>{const x=subjectKey(a),y=x==null?null:subjectKey(b);return y==null?null:x<y?x+"\u0002"+y:y+"\u0002"+x;};
    function remember(type,question,key,ask){
      const m=key!=null&&keyed(type,question);
      if(!m)return ask();
      let r=m.get(key);
      if(r===undefined)m.set(key,r=ask());
      return r;
    }
    function first(type,o){return remember(type,"first",keyed(type,"first")&&subjectKey(o),()=>{for(const r of byType[type])if(extra(r,o)&&r.m1(o))return r;return null;});}
    // Preferences, land limits and hole limits each take the first matching
    // rule that supplies them. Keep the limit's own rule for DRC attribution.
    function viaStyle(o){
      let first,land,hole,diameter,drill;
      for(const r of byType.viaStyle)if(r.m1(o)){
        first??=r;
        if(r.diameterMin!=null||r.diameterMax!=null)land??=r;
        if(r.holeMin!=null||r.holeMax!=null)hole??=r;
        diameter??=r.diameterPreferred;
        drill??=r.holePreferred;
        if(land&&hole&&diameter!=null&&drill!=null)break;
      }
      return {first,land,hole,diameter,drill};
    }
    // Both scopes of a rule are tried both ways round, so a pair's answer is that of its two keys in either order.
    function either(type,a,b){return remember(type,"either",keyed(type,"either")&&pairKey(a,b),()=>eitherRule(type,a,b));}
    function eitherRule(type,a,b){
      for(const r of byType[type]){
        if(!r.measured){if(r.m1(a)||r.m1(b))return r;continue;}
        const p=r.scopePlan, av=scopeTest(p,a),bv=scopeTest(p,b);
        if(av===true||bv===true)return r;
        if(av===null)missing(r,"scope",p,a);
        if(bv===null)missing(r,"scope",p,b);
      }
      return null;
    }
    function pairMatches(r,a,b){
      if(!r.measured)return r.m1(a)&&r.m2(b)||r.m1(b)&&r.m2(a);
      const p=r.scopePlan,q=r.scope2Plan, x=scopeTest(p,a), y=scopeTest(q,b);
      if(x===true&&y===true)return true;
      const u=scopeTest(p,b),v=scopeTest(q,a);
      if(u===true&&v===true)return true;
      if(x!==false&&y!==false){if(x===null)missing(r,"scope",p,a);if(y===null)missing(r,"scope2",q,b);}
      if(u!==false&&v!==false){if(u===null)missing(r,"scope",p,b);if(v===null)missing(r,"scope2",q,a);}
      return false;
    }
    function pair(type,a,b){
      const r=remember(type,"pair",keyed(type,"pair")&&pairKey(a,b),()=>byType[type].find(r=>pairMatches(r,a,b))??null);
      if(r?.ignoreFootprintPadPairs&&a.kind==="pad"&&b.kind==="pad"&&a.ck!=="hole"&&b.ck!=="hole"&&a.id!=null&&a.id===b.id&&a.component&&a.component===b.component)return null;
      return r;
    }
    const clearanceRule=(a,b)=>pair("clearance",a,b);
    // A directional rule holds one object against a set of references on the board (Return Path Vias:
    // a via against the reference nets; Relative Delay: a signal against its reference signals). The
    // object answers to the highest-priority rule whose scopes both match: the first the object, the
    // second something on the board, which the caller's referenced(rule) says. As Altium resolves every
    // rule: "The system goes through the rules from highest to lowest priority and picks the first one
    // whose scope expression(s) match" (Defining, Scoping & Managing PCB Design Rules: Rule Priority).
    function directed(type,o,referenced){for(const r of byType[type])if(referenced(r)&&extra(r,o)&&r.m1(o))return r;return null;}
    // What an incremental re-check must know about the rules' scopes: the objects they name (anchors,
    // names), whether part edits can change membership (usesParts) or a measured length (length), and
    // their dependencies. recheckFor(types) reads only the rules of those types: online DRC checks
    // local types and leaves net-wide ones (Matched Lengths …) to batch DRC, so their scopes must not
    // turn a part move into a whole-board check. A rule(MinWidth) scope also reads the Width rules.
    function recheckOf(rows,deps){
      const anchors=new Set(),names=new Set(),own=deps||new Set();
      let bound=false;
      for(const r of rows)for(const [scope,plan] of [[r.scope,r.scopePlan],[r.scope2,r.scope2Plan]]){
        if(!deps)for(const k of plan?.dependencies || [])own.add(k);
        for(const ref of plan?.references || []){
          const id=ref.target?.itemId ?? ref.target?.id;
          if(!id || ref.family!=="anchor"&&!scope?.bindings?.length)continue;
          anchors.add(id);bound=true;
          if(!scope.bindings?.some(b=>b.span[0]===ref.span[0]&&b.span[1]===ref.span[1]))names.add(ref.name);
        }
      }
      return {anchors,names,usesParts:[...own].some(k=>PART_RELATIONS.has(k)),bound,length:own.has("field:length"),dependencies:own};
    }
    const recheckBoardItems = recheckOf(Object.values(byType).flat(),dependencies);
    function recheckFor(types){
      const rows=[],seen=new Set();
      const add=t=>{if(seen.has(t))return;seen.add(t);for(const r of byType[t]||[])rows.push(r);};
      for(const t of types)add(t);
      if(rows.some(r=>[r.scopePlan,r.scope2Plan].some(p=>p?.dependencies?.includes("rule:MinWidth"))))add("width");
      return recheckOf(rows,null);
    }

    // What the scopes of these rule types hold, as plain data (kit.membership keeps and compares
    // it). A scope is read as a tree of leaves, each followed in the cheapest way that is exact:
    //   a named set (class, pair, signal, tag, xSignal, component class)  one mark per net or
    //       component, read through the context the scope was compiled in
    //   a comparison of the net name or of the designator alone   the same: it is a set of names
    //   a distance (near U3 within 1 mm)   the anchor and its reach as a box
    //   a room                             its outline's box
    //   a comparison that reads a parameter or another object's field   one mark per object
    //   a scope about nets (net where length > 50 mm)   its answer per net
    //   the object's own fields, kind, layer and pin    nothing: they change only when it does
    // A rule whose scope has a leaf that fits none of these is forced: it cannot be followed.
    // Each rule also gives, per side, a cover: a tree that names the objects the side may hold.
    // The same reading for the same types, while these compiled rules stand (a scope about nets reads
    // the nets on the board, so its reading is made each time).
    const membersRead=new Map();
    function members(types){
      const list=[...types].sort(),key=list.join(","),held=membersRead.get(key);
      if(held)return held;
      const m=membersOf(list);
      if(!m.netNames)membersRead.set(key,m);
      return m;
    }
    function membersOf(types){
      const rows=[],seen=new Set();
      const add=t=>{if(seen.has(t))return;seen.add(t);for(const r of byType[t]||[])rows.push(r);};
      for(const t of types)add(t);
      if(rows.some(r=>[r.scopePlan,r.scope2Plan].some(p=>p?.dependencies?.includes("rule:MinWidth"))))add("width");
      const doc=cx?.doc,library=cx?.defs??new Map((project?.library||[]).map(d=>[d.id,d]));
      const netSets=new Map(),componentSets=new Map(),distances=[],roomNames=new Set(),objectLeaves=new Map(),netPlans=[],forced=new Set(),rules=[];
      let signalFields=false;
      const fieldOf=k=>k.startsWith("field:")?k.slice(6).toLowerCase():null;
      function side(r,which,scope,plan){
        if(allScope(scope))return {all:true};
        const key=r.id+"/"+which;
        if(plan.kind==="net"){
          // The subject is the net itself, so the whole scope is asked per net. A measured length,
          // a rule value or another object's field can move with any edit.
          const every=plan.dependencies.some(k=>!k.startsWith("kind:")&&!k.startsWith("relation:")&&!(fieldOf(k)!=null&&fieldOf(k)!=="length"));
          netPlans.push({plan,every});
          return {tree:{t:"netplan",at:netPlans.length-1},plain:false};
        }
        let near=false,room=false,bad=false;
        const bindingAt=span=>scope.languageVersion!==undefined?scope.bindings?.find(b=>b.span[0]===span?.[0]&&b.span[1]===span?.[1]):undefined;
        const walk=n=>{
          if(!n||typeof n!=="object"){bad=true;return {t:"all"};}
          if(n.type==="and"||n.type==="or")return {t:n.type,args:n.args.map(walk)};
          if(n.type==="not")return {t:"not",arg:walk(n.arg)};
          if(n.type==="boolean")return {t:"all"};
          if(n.type==="relation"){
            if(OWN_RELATIONS.has(n.family))return {t:"all"};
            let target;
            try{target=queryContext.resolveRef({family:n.family,name:n.name,span:n.nameSpan,binding:bindingAt(n.nameSpan)})?.target;}catch{target=null;}
            if(n.family==="room"){room=true;roomNames.add(target?.name??n.name);return {t:"room",name:target?.name??n.name};}
            if(!MEMBER_RELATIONS.has(n.family)||!target){bad=true;return {t:"all"};}
            const sets=n.family==="componentclass"?componentSets:netSets,id=n.family+"\u0001"+(target.id??target.entityId??target.signalId??"")+"\u0001"+(target.name??n.name);
            if(!sets.has(id))sets.set(id,{family:n.family,target,at:sets.size});
            return {t:sets===netSets?"net":"component",at:sets.get(id).at};
          }
          if(n.type==="near"){
            near=true;
            const mm=plan.measurements?.find(m=>m.span?.[0]===n.span[0]&&m.span?.[1]===n.span[1])?.radiusMm;
            let target,reach;
            try{
              target=queryContext.resolveRef({family:"anchor",name:n.name,span:n.nameSpan,binding:bindingAt(n.nameSpan)})?.target;
              reach=target&&Number.isFinite(mm)?queryContext.geometry?.prepareNear?.({anchor:target,mode:n.mode,radius:mm,kind:plan.kind}):null;
            }catch{reach=null;}
            if(!reach?.ok||!reach.bounds?.every?.(Number.isFinite)){bad=true;return {t:"all"};}
            const d={key:key+"@"+n.span[0],rule:r.id,anchor:target.id,box:reach.bounds.slice(0,4)};
            distances.push(d);
            return {t:"box",box:d.box};
          }
          if(n.type!=="compare"){bad=true;return {t:"all"};}
          // A comparison is compiled on its own, to see what it alone reads.
          const from=n.span[0],prefix="object where ";
          const bindings=(scope.languageVersion!==undefined?scope.bindings||[]:[]).filter(b=>b.span[0]>=from&&b.span[1]<=n.span[1])
            .map(b=>({...b,span:[b.span[0]-from+prefix.length,b.span[1]-from+prefix.length]}));
          const record={languageVersion:1,source:prefix+plan.source.slice(from,n.span[1]),...(bindings.length&&{bindings})};
          const lp=plans(record).plan;
          if(!lp){bad=true;return {t:"all"};}
          // Reading only the net name, or only the designator, it holds a set of nets or of components.
          const read=lp.dependencies.filter(k=>!k.startsWith("kind:")).map(fieldOf);
          const names=read.length&&read.every(f=>NET_NAME_FIELDS.has(f))?netSets:read.length&&read.every(f=>DESIGNATOR_FIELDS.has(f))&&scopeTest(lp,{})===false?componentSets:null;
          if(names){
            const id="compare\u0001"+JSON.stringify(record);
            if(!names.has(id))names.set(id,{plan:lp,at:names.size});
            return {t:names===netSets?"net":"component",at:names.get(id).at};
          }
          let outside=false,variant=false;
          for(const k of lp.dependencies){
            if(k.startsWith("kind:")||k.startsWith("rule:")||k.startsWith("reference:"))continue;
            if(k==="derived:signals"){signalFields=true;continue;}
            const f=fieldOf(k);
            if(f==null)bad=true;
            else if(SIGNAL_FIELDS.has(f))signalFields=true;
            else if(VARIANT_FIELDS.has(f))variant=true;
            else if(!OWN_FIELDS.has(f))outside=true;
          }
          const refs=(lp.references||[]).filter(ref=>ref.family==="scalar");
          if(refs.length)outside=true;
          if(outside&&variant)bad=true;
          else if(outside){
            const id=JSON.stringify(record);
            if(!objectLeaves.has(id))objectLeaves.set(id,{plan:lp,anchors:refs.map(ref=>ref.target?.itemId).filter(Boolean)});
          }
          return {t:"all"};
        };
        // A scope that only names a kind (keepout) has no condition to walk.
        const tree=plan.ast?walk(plan.ast):{t:"all"};
        if(!plan.ast&&plan.dependencies.some(k=>k.startsWith("relation:")))bad=true;
        // The walk must account for everything the compiler said the scope reads.
        for(const k of plan.dependencies){
          if(k.startsWith("kind:")||k.startsWith("relation:")||k.startsWith("reference:")||k.startsWith("rule:")||k.startsWith("field:")||k==="derived:signals")continue;
          if(near&&(k.startsWith("geometry:")||k.startsWith("item:")||k.startsWith("definition:")))continue;
          bad=true;
        }
        if(bad)forced.add(r.id);
        const variant=plan.dependencies.some(k=>k==="relation:layer"||VARIANT_FIELDS.has(fieldOf(k)));
        return {tree,plan,plain:!bad&&!near&&!room&&!variant};
      }
      for(const r of rows){
        const sides=[side(r,"scope",r.scope,r.scopePlan)];
        if(r.scope2Plan)sides.push(side(r,"scope2",r.scope2,r.scope2Plan));
        rules.push({id:r.id,type:r.type,sides,json:JSON.stringify(r,(k,v)=>k==="m1"||k==="m2"||k==="scopePlan"||k==="scope2Plan"?undefined:v)});
      }
      const SEP="\u0001";
      const marks=(sets,row)=>{
        let out="",any=false;
        for(const {family,target,plan} of sets.values()){const v=plan?scopeTest(plan,row)!==false:queryContext.relation(row,family,target)===true;any||=v;out+=v?"1":"0";}
        return any?out:"";
      };
      // One mark per net: its named sets, its signal fields when a scope compares them, and the
      // answer of each scope about nets.
      const net=name=>{
        const row={net:name};
        let sets=marks(netSets,row),fields="",own="";
        if(signalFields){
          const v=["signal.name","polarity","paired"].map(k=>queryContext.fieldValue(row,k)??null);
          if(v[0]!=null||v[1]!=null||v[2]===true)fields=JSON.stringify(v);
        }
        if(netPlans.length){
          const subject=netSubject(name);
          for(const {plan} of netPlans){const v=scopeTest(plan,subject);own+=v===true?"1":v===null?"?":"0";}
          if(!/[1?]/.test(own))own="";
        }
        return sets||fields||own?(sets||"0".repeat(netSets.size))+SEP+fields+SEP+own:"";
      };
      const subjects=item=>ruleSubjects(item,library,doc);
      // One mark per object: each comparison that reads beyond the object, asked of its subjects.
      const object=item=>{
        let out="",any=false;
        for(const s of subjects(item))for(const {plan} of objectLeaves.values()){const v=scopeTest(plan,s);any||=v!==false;out+=v===true?"1":v===null?"?":"0";}
        return any?out:"";
      };
      // Whether an object may be in a plain side's scope (asked of each of its subjects).
      const holds=(sd,item)=>subjects(item).some(s=>scopeTest(sd.plan,s)!==false);
      const rest={...set};
      // Per-net values beside the list mirror the rules scoped to one net: the rules speak for them.
      for(const k of ["list","netClasses","diffPairs","diffPairClasses","nets"])delete rest[k];
      return {rules,base:JSON.stringify(rest),forced:[...forced],net,component:ref=>marks(componentSets,{component:ref}),
        nets:netSets.size>0||signalFields||netPlans.length>0,components:componentSets.size>0,everyEdit:netPlans.some(p=>p.every),
        // Whether a scope reads a length (a net's measured length or a track's own): what the length module adds to an answer.
        length:rows.some(r=>[r.scopePlan,r.scope2Plan].some(p=>p?.dependencies?.some(k=>k==="measurement:length"||k==="field:length"))),
        // A scope about nets is asked of every net the rules know, routed or not.
        netNames:netPlans.length?boardNets(doc,set):null,
        distances,roomNames,object,objects:objectLeaves.size>0,objectAnchors:[...new Set([...objectLeaves.values()].flatMap(l=>l.anchors))].sort(),holds};
    }

    return {set,byType,first,viaStyle,either,pair,directed,clearanceRule,clearanceReady,classes,pairs,pairOfNet,pairClasses,matcher,profiles,signals:env,dependencies,diagnostics,measurementIssues,recheckBoardItems,recheckFor,members};
  }

  // ---------------------------------------------------------------- query API
  // Constraint values of the highest-priority enabled rule of `type` matching the
  // object, or null. Width and differential-pair values can vary by layer.
  // Profile values for a rule on a layer: {min, preferred, max, ...} or null.
  // cache: a Map owned by one compiled rule set (resolver or DRC run), so the
  // stack is read once per profile and layer.
  function profileAt(r,layer,board,cache,stack){
    if(!r?.impedanceProfile||!board||copperIndex(layer)==null)return null;
    const k=r.impedanceProfile+"\u0001"+layer+"\u0001"+(stack||"");
    if(cache?.has(k))return cache.get(k);
    let v=null;try{v=globalThis.WaffleStackup?.profileValues?.(board,r.impedanceProfile,layer,undefined,stack||undefined)||null;}catch{v=null;}
    v=v&&!v.error&&v.width>0?v:null;cache?.set(k,v);
    return v;
  }
  function widthAt(r,layer){
    const row=layer&&r.layers&&own(r.layers,layer)?r.layers[layer]:null;
    if(!row)return r;
    const min=row.widthMin??r.min,max=row.widthMax??r.max;
    const preferred=row.widthPreferred??(r.preferred==null?null:Math.min(max??Infinity,Math.max(min,r.preferred)));
    return {min,max,preferred};
  }
  function constraint(r,layer,kind,board,cache,stack){
    if(!r)return null;
    const out={type:r.type,ruleId:r.id,ruleName:r.name,priority:r.priority};
    for(const f of TYPES[r.type].fields){
      const value=r[f.key];
      if(f.kind==="layerTable"&&f.optional&&value==null)continue;
      out[f.key]=Array.isArray(value)?[...value]:plain(value)?JSON.parse(JSON.stringify(value)):value;
    }
    if(r.type==="width"&&layer&&r.layers&&own(r.layers,layer))Object.assign(out,widthAt(r,layer));
    if(r.type==="diffPairsRouting"&&layer&&r.layers&&own(r.layers,layer))Object.assign(out,r.layers[layer]);
    if(r.type==="polygonConnect"&&kind&&r.kinds&&own(r.kinds,kind))Object.assign(out,r.kinds[kind]);
    // Clearance: routeGap is the gap routing tools keep from new copper; maxGap the largest cell.
    if(r.type==="clearance"){out.routeGap=clearanceRoute(r);out.maxGap=clearanceMax(r);}
    const p=profileAt(r,layer,board,cache,stack);
    if(p){
      out.impedance={profile:r.impedanceProfile,target:p.target,tolerance:p.tolerance,z:p.z,width:p.width,gap:p.gap,ground:p.ground,delay:p.result.delay,eeff:p.result.eeff};
      if(r.type==="width")Object.assign(out,{min:p.minWidth,preferred:p.width,max:p.maxWidth});
      else Object.assign(out,{widthMin:p.minWidth,widthPreferred:p.width,widthMax:p.maxWidth,gapMin:p.minGap,gapPreferred:p.gap,gapMax:p.maxGap});
    }
    return out;
  }
  function objectFor(R,o){
    let net=o.net||"",pair=o.pairName||o.pair||undefined;
    if(pair&&!net)net=R.pairs.get(pair)?.positive||"";
    return {...o,net,pair,span:o.span ?? (o.layer!=null?sideSpan(o.layer):undefined)};
  }
  // A board's stored rules are compiled once and the compile is kept for as long as nothing it read has
  // changed. The journal's position says so between two edits. Past an edit, the change summary
  // (edit-summary.js) names what changed, and the compile stands while that is none of: a field outside
  // the items (the rules, the classes, the stack-up, the library ...), the signal model and the component
  // classes it was compiled with, a part's designator, nets or parameters when a scope tests parts by a
  // named set, an object one of its scopes is bound to or names, and any object at all when a scope reads
  // a net's length (recheckBoardItems lists what the scopes read). A rule set the caller passes is compiled
  // each time, and so are the stored ones while the journal cannot be read. A board keeps a compile for
  // each library and project it was asked with (a caller without a project reads the board's own rules).
  // A drag moves objects the journal has not recorded: a compile stands through it, and one made during
  // it is kept, only when no scope reads what a drag changes (dragProof).
  const compiledAt=new WeakMap(),KEPT_COMPILES=4;
  const signalsOf=(board,project,o)=>{try{return globalThis.WaffleSignals?.scopeEnv?.(board,project,o)||null;}catch{return null;}};
  const classesOf=(board,project,o)=>{try{return globalThis.WaffleComponentClasses?.map?.(board,project,o)||null;}catch{return null;}};
  const partFacts=p=>p?.kind==="part"?JSON.stringify([p.ref,p.pinNets,p.parameters,p.def,p.link]):"";
  function frozenChanged(R,S,hasPart){
    for(const k of R.dependencies||[]){
      if(k.startsWith("geometry:")||k.startsWith("measurement:"))return true;
      if(k.startsWith("definition:")){if(hasPart)return true;continue;}
      if(k.startsWith("item:")){const at=k.lastIndexOf("/");if(at<0||S.objects.has(k.slice(at+1)))return true;continue;}
      if(k.startsWith("reference:")){
        const id=k.slice(10);
        if(id.startsWith('["item",')){
          let itemId=null;try{itemId=JSON.parse(id)[2];}catch{}
          if(!itemId||S.objects.has(itemId))return true;
        }else if(S.objects.has(id))return true;
      }
    }
    return false;
  }
  const sameMapSets=(a,b)=>{
    if(a===b)return true;
    if(!a||!b||a.size!==b.size)return false;
    for(const [k,sa] of a){const sb=b.get(k);if(!sb||sa.size!==sb.size)return false;for(const x of sa)if(!sb.has(x))return false;}
    return true;
  };
  function compileStands(old,S,board,project,options){
    if(!S?.outside||S.outside.any)return false;
    const R=old.compiled,read=R.recheckBoardItems;
    if(read.length&&S.objects.size)return false;
    // A part that came, went, or changed its designator, definition or pins rebinds what names it
    // (component classes, signals, a designator two parts shared).
    let hasPart=false;
    for(const x of S.objects.values()){
      const was=x.was?.kind==="part"?x.was.item:null,now=x.now?.kind==="part"?x.now.item:null;
      if(!was&&!now)continue;
      hasPart=true;
      if(!was||!now||was.ref!==now.ref||was.def!==now.def||JSON.stringify(was.pinNets||null)!==JSON.stringify(now.pinNets||null))return false;
    }
    // A scope that reads geometry, another object or a measurement took them as they stood when compiled.
    if(S.objects.size&&frozenChanged(R,S,hasPart))return false;
    if(hasPart){
      if(signalsOf(board,project,options)!==(R.signals||null))return false;
      if(read.usesParts){
        if(classesOf(board,project,options)!==old.classes)return false;
        for(const x of S.objects.values())
          if((x.was?.kind==="part"||x.now?.kind==="part")&&partFacts(x.was?.item)!==partFacts(x.now?.item))return false;
      }
    }
    if(read.bound)for(const x of S.objects.values())for(const side of [x.was,x.now]){
      if(side&&(read.anchors.has(side.id)||read.names.has(side.id)||read.names.has(side.item.ref)||read.names.has(side.item.name)))return false;
    }
    return true;
  }
  // A drag moves and reshapes objects, and reroutes tracks, without changing a part's designator,
  // definition, pins or parameters, or the rules, classes and stack-up. A compile reads none of what it
  // changes when no scope reads geometry or another object's facts (FROZEN_READS), a net's length, or an
  // object it is bound to or names, and the signal model and component classes are the ones it was made with.
  function dragProof(R,board,project,classes,options){
    const read=R.recheckBoardItems;
    if(read.length||read.bound)return false;
    for(const k of R.dependencies||[])
      if(k.startsWith("geometry:")||k.startsWith("item:")||k.startsWith("measurement:")||k.startsWith("definition:")||k.startsWith('reference:["item",'))return false;
    if(signalsOf(board,project,options)!==(R.signals||null))return false;
    return !read.usesParts||sameMapSets(classesOf(board,project,options),classes);
  }
  // What a board's rules read from the project's other documents: the signal model (schematic directives:
  // one identity while its content stands, signals.js) and the component classes (sheet classes and Class
  // parameters, compared by content). Another document's edit that leaves both as they were (a wire moved, a
  // sheet renamed that names no class and holds no directive) changes no finding.
  const outsideReads=(board,project,options)=>({signals:signalsOf(board,project,options),classes:classesOf(board,project,options)});
  const sameOutsideReads=(a,b)=>!!a&&!!b&&a.signals===b.signals&&sameMapSets(a.classes,b.classes);
  function compiledRules(board,options={}){
    const source=stored(board,options.project),rules=options.rules??source,store=options.store,storeEnv=store?{store}:undefined;
    const fresh=()=>compile(migrate(rules),{doc:board,defs:options.defs,project:options.project,explicit:rules!==source,...storeEnv});
    const E=rules===source&&globalThis.WaffleEditSummary;
    if(!E)return fresh();
    const env={project:options.project,...storeEnv},storeKey=store||globalThis.WaffleUndoStore;
    let at=null;
    try{at=E.cursor(board,env);}catch{at=null;}
    if(!at?.stamp)return fresh();
    const dragging=!!globalThis.WaffleNavHost?.drag?.(),kept=compiledAt.get(board)||[];
    // (A compile made with the query compiler is not one made without it.)
    const query=!!globalThis.WaffleDesignQuery;
    const old=kept.find(e=>e.store===storeKey&&e.defs===options.defs&&e.project===options.project&&e.query===query);
    if(old){
      let stands=old.seq===at.seq&&old.stamp===at.stamp.text;
      if(!stands){
        let S=null;
        try{S=E.of(board,old.cursor,env);}catch{S=null;}
        if(compileStands(old,S,board,options.project,storeEnv)){old.seq=at.seq;old.stamp=at.stamp.text;old.cursor=S.cursor;stands=true;}
      }
      if(stands&&(!dragging||dragProof(old.compiled,board,options.project,old.classes,storeEnv)))return old.compiled;
    }
    const compiled=fresh(),classes=compiled.recheckBoardItems.usesParts?classesOf(board,options.project,storeEnv):null;
    // One made during a drag that read what the drag moved is not the compile of the journal's position.
    if(dragging&&!dragProof(compiled,board,options.project,classes,storeEnv))return compiled;
    compiledAt.set(board,[{seq:at.seq,stamp:at.stamp.text,cursor:at,store:storeKey,defs:options.defs,project:options.project,query,compiled,classes},
      ...kept.filter(e=>e!==old)].slice(0,KEPT_COMPILES));
    return compiled;
  }
  // The optional modules that check a rule type: without one, drc() notes "… need the … module".
  // An editor-thread caller loads the ones its rules use (WaffleDRC.prepare); the worker has them all.
  const RULE_MODULES={viaStub:"WaffleViaStubs",dfaSpacing:"WaffleDFA",length:"WaffleLength",matchedLengths:"WaffleLength",
    delay:"WaffleTiming",matchedDelays:"WaffleTiming",relativeDelay:"WaffleTiming",componentClearance:"WaffleCollision3D",routingTopology:"WaffleTopology",
    parallelSegment:"WaffleParallelSegment",returnPath:"WaffleReturnPath",currentCapacity:"WaffleIPC2152",returnPathVia:"WaffleViaFence",
    zClearance:"WaffleZClearance",flexRouting:"WaffleFlexDRC",flexBuild:"WaffleFlexDRC",width:"WaffleImpedanceChecks",diffPairsRouting:"WaffleImpedanceChecks",
    sameNetClearance:"WaffleSameNetClearance",solderMaskSliver:"WaffleMoreRules",smtToCorner:"WaffleMoreRules",smtToPlane:"WaffleMoreRules",smtNeckDown:"WaffleMoreRules",viaCount:"WaffleMoreRules",
    fabricationTestpointUsage:"WaffleMoreRules",assemblyTestpoint:"WaffleMoreRules",assemblyTestpointUsage:"WaffleMoreRules",acuteAngle:"WaffleMoreRules",viasUnderSmd:"WaffleMoreRules"};
  const TIMING_MODULES=new Set(["delay","matchedDelays","relativeDelay"]);
  // What each rule type reads, the one declaration of it: the object kinds whose edits can change its
  // findings ("*": any kind), and the extracted features beyond copper it measures ("silk": overlay
  // features, "legend": legend ink, "openings": pad mask openings). Incremental DRC skips the types an edit's kinds
  // do not reach (rulesReadingKinds); extract() builds overlay features only for a type that reads them.
  for(const t of ORDER){
    const r=TYPES[t].reads;
    if(!Array.isArray(r)||!r.length||r.some(k=>typeof k!=="string"||!k))throw Error("Rule type "+t+" declares no reads.");
  }
  const RULE_READS=Object.freeze(Object.fromEntries(ORDER.map(t=>[t,Object.freeze([...TYPES[t].reads])])));
  const READ_FEATURES=new Set(["silk","legend","openings"]);
  const readsFeature=(t,f)=>RULE_READS[t]?.includes(f)??true;
  const MORE_RULE_TYPES=ORDER.filter(t=>RULE_MODULES[t]==="WaffleMoreRules");
  // The features beyond copper these objects produce (the ones RULE_READS names), from one extraction of
  // them alone that builds no overlay: overlay ink, legend ink (a part's text and footprint, text, or an
  // object on an overlay layer) and pad mask openings. Vias give no opening: no check measures one.
  function featuresOf(doc,defs,items){
    const geo=extract({...doc,items},defs,{silk:false}),out=new Set();
    if(geo.overlay)out.add("silk");
    if(items.some(i=>i.kind==="part"||i.kind==="label"||i.kind==="text"||SILK.has(i.layer)))out.add("legend");
    if(geo.pads.length)out.add("openings");
    return out;
  }
  // The types an edit can change: those reading one of its object kinds (any, with kinds null) or one of
  // the features its objects produce or produced (featuresOf; every feature, with features null).
  function rulesReadingKinds(ruleTypes,kinds,features=null){
    if(!kinds&&!features)return [...ruleTypes];
    const set=kinds&&(kinds instanceof Set?kinds:new Set(kinds));
    return [...ruleTypes].filter(t=>!own(RULE_READS,t)||RULE_READS[t].some(k=>READ_FEATURES.has(k)?!features||features.has(k):!set||k==="*"||set.has(k)));
  }
  function modulesFor(rules,doc){
    const lazy=new Set(globalThis.WaffleLazy?.modules?.()||[]),out=new Set();
    const add=name=>{if(!globalThis[name]&&lazy.has(name))out.add(name);};
    for(const r of rules?.list||[]){
      if(r.enabled===false)continue;
      if(own(RULE_MODULES,r.type))add(RULE_MODULES[r.type]);
      if(TIMING_MODULES.has(r.type))add("WaffleLength");
      // An xSignal scope (XS_SCOPE) is checked by WaffleXSignals using WaffleLength.
      if(/xsignal/i.test(JSON.stringify([r.scope,r.scope2]))){add("WaffleXSignals");add("WaffleLength");}
    }
    if(doc&&(doc.mcad?.enclosure||globalThis.WaffleMCADStep?.current?.(doc)))add("WaffleCollision3D");
    return [...out];
  }
  // One raw physical DRC for the release gate and the Output Jobs report.
  // The gate counts active findings and the report retains the waived findings separately.
  function reportInput(doc,options={}){
    const project=options.project,defs=new Map(project.library.map(d=>[d.id,d]));
    const rules=stored(doc,project)||defaults();
    const host=options.cache;let cached,conn=null;
    if(globalThis.WaffleConnectivity)conn=()=>host?(host.connections||=WaffleConnectivity.inspect(doc,defs,undefined,{project})):(cached||=WaffleConnectivity.inspect(doc,defs,undefined,{project}));
    const all=(globalThis.WaffleDRC?.run||drc)(doc,defs,rules,{connections:conn,project,limit:options.limit,checkMode:"all"});
    const W=globalThis.WaffleDRCWaivers,hasWaivers=Array.isArray(doc.drcWaivers)&&doc.drcWaivers.length>0;
    const split=hasWaivers&&W?.apply?W.apply(doc,all):null;
    const warnings=hasWaivers&&!W?.apply?["DRC waivers are not loaded: waived violations are counted."]:[];
    return {all,result:split?split.result:all,waived:split?.waived||[],warnings};
  }
  function resolver(board,options={}){
    const R=options.compiled||compiledRules(board,options);
    const resolve=(type,o={})=>{
      if(!own(TYPES,type))fail("Unknown rule type "+type+".");
      const a=objectFor(R,o),st=o.stack??(o.at?globalThis.WaffleStackup?.stackAt?.(board,o.at):null)??null;
      // The tuner and Constraint Manager address a timing subject by its net name.
      if(a.net&&!a.kind&&!a.item&&NET_TIMING_RULES.has(type))Object.assign(a,netSubject(a.net));
      // A long-lived resolver drops cached profile values when the stack-up changes (edits mutate it in place).
      if(board&&globalThis.WaffleStackup?.signature){const sg=WaffleStackup.signature(board);if(R.profiles.sig!==sg){R.profiles.clear();R.profiles.sig=sg;}}
      if(TYPES[type].two)return constraint(R.pair(type,a,objectFor(R,{...o,net:o.net2??"",pairName:undefined,pair:undefined})),o.layer,null,board,R.profiles,st);
      if(type==="viaStyle"){
        const {first,land,hole,diameter,drill}=R.viaStyle(a);
        return first?constraint({...first,diameterPreferred:diameter??null,holePreferred:drill??null,
          diameterMin:land?.diameterMin??null,diameterMax:land?.diameterMax??null,
          holeMin:hole?.holeMin??null,holeMax:hole?.holeMax??null},o.layer,o.padKind,board,R.profiles,st):null;
      }
      return constraint(R.first(type,a),o.layer,o.padKind,board,R.profiles,st);
    };
    // Match the same via-land and plated-hole subjects as the batch manufacturing checks.
    resolve.viaLimits = (net, style = {}, at, span = [0,127]) => {
      const item = {...style,kind:"via",layer:"Multi",net,x:at?.[0],y:at?.[1]};
      const via = {...copperSubject(item,null,"via",at),span};
      const radius=(style?.drill||0)/2;
      const hole={...via,ck:"hole",box:at&&[at[0]-radius,at[1]-radius,at[0]+radius,at[1]+radius]};
      return A.viaLimits(R.viaStyle(via),R.first("holeSize",hole),R.first("annularRing",hole));
    };
    const clearance=R.byType.clearance;
    resolve.clearanceReady=R.clearanceReady;
    resolve.clearanceMax=clearance.reduce((v,r)=>Math.max(v,clearanceMax(r)),0);
    const clearanceDeps = new Set(clearance.flatMap(r=>[...(r.scopePlan.dependencies || []),...(r.scope2Plan?.dependencies || [])]));
    resolve.typedClearance=clearance.some(r=>r.objects)||[...clearanceDeps].some(k=>!netRead(k));
    resolve.spatialClearance=[...clearanceDeps].some(k=>k.startsWith("geometry:")||k==="relation:room");
    resolve.holeClearance=clearance.some(r=>Object.keys(r.objects||{}).some(k=>k.endsWith("-hole")));
    // A numeric limit includes zero. Null means the available compiler found no applicable rule.
    // Undefined means the scope compiler needed by an enabled Clearance rule is unavailable.
    resolve.routingClearance=(a,b,layer)=>{
      if(!R.clearanceReady)return undefined;
      const span=layer!=null?sideSpan(layer):undefined;
      const r=R.clearanceRule({net:a||"",layer,span},{net:b||"",layer,span});
      return r?clearanceRoute(r):null;
    };
    resolve.clearanceBetween=(a,b)=>R.clearanceReady?clearanceLimit(R.clearanceRule(a,b),a.ck,b.ck):undefined;
    return resolve;
  }
  const query=(board,type,o={},options={})=>resolver(board,{...options,project:options.project??o.project,rules:options.rules??o.rules})(type,o);
  // The class and pair keys of a rule set, else (none stored) those of the board's imported class records
  // (doc.sourceClasses: Altium Classes6 / DifferentialPairs6, KiCad net classes; altium-rules.js classes()).
  function designKeys(set,board){
    if(set.netClasses!==undefined||set.diffPairs!==undefined||set.diffPairClasses!==undefined||!Array.isArray(board?.sourceClasses)||!globalThis.WaffleAltiumRules?.classes)return set;
    let c=null;try{c=WaffleAltiumRules.classes(board.sourceClasses);}catch{c=null;}
    if(!c)return set;
    const out={...set};
    if(Object.keys(c.netClasses).length)out.netClasses=c.netClasses;if(c.diffPairs.length)out.diffPairs=c.diffPairs;if(Object.keys(c.diffPairClasses).length)out.diffPairClasses=c.diffPairClasses;
    return out;
  }
  // Net classes and differential pairs a board's rules see: the signal model's view with a signals store
  // (tags, stages), else the rules' own keys.
  function netClasses(board,options={}){const set=designKeys(migrate(options.rules??stored(board,options.project)),board),env=signalEnv(set,{doc:board,project:options.project,explicit:options.rules!=null});
    if(env){const out={};for(const [k,v] of env.classes)setOwn(out,k,[...v]);return out;}
    return copyClasses(set.netClasses);}
  function diffPairs(board,options={}){
    const set=designKeys(migrate(options.rules??stored(board,options.project)),board),env=signalEnv(set,{doc:board,project:options.project,explicit:options.rules!=null});
    if(env){const classes=[...env.pairClasses];return [...env.pairs.values()].map(p=>({name:p.name,positive:p.positive,negative:p.negative,signal:p.signal,classes:classes.filter(([,m])=>m.has(p.name)).map(([k])=>k)}));}
    const classes=Object.entries(set.diffPairClasses||{});
    return (set.diffPairs||[]).map(p=>({...p,classes:classes.filter(([,m])=>m.includes(p.name)).map(([k])=>k)}));
  }
  // Net groups for Matched Lengths rules. Each net belongs to the first
  // (highest-priority) rule that scopes it.
  const hasXsDep=plan=>!!plan?.dependencies?.some(k=>k==="relation:xsignal"||k==="relation:xsignalclass");
  const XS_SCOPE=r=>hasXsDep(r?.scopePlan)||hasXsDep(r?.scope2Plan);
  function matchedGroups(board,options={}){
    const R=options.compiled??(options.rules!=null?compile(migrate(options.rules),{doc:board,project:options.project,explicit:true}):compiledRules(board,{project:options.project}));
    const type=options.type||"matchedLengths",rulesList=R.byType[type]||[];
    if(!rulesList.length)return [];
    const nets=options.nets?[...options.nets]:boardNets(board,R.set,options.boardNames);
    const cache=R._matchedCache??=new Map(),cKey=type+"|"+(options.nets?"N":"B"),hit=cache.get(cKey);
    if(hit&&hit.nets.length===nets.length&&hit.nets.every((n,i)=>n===nets[i]))return hit.groups;
    const groups=rulesList.map(r=>({ruleId:r.id,ruleName:r.name,priority:r.priority,tolerance:r.tolerance,withinPair:r.withinPair,pairTolerance:r.pairTolerance,nets:[],pairs:[]}));
    for(const net of nets){
      const o={...netSubject(net),pair:R.pairOfNet.get(net)?.name},i=rulesList.findIndex(r=>!XS_SCOPE(r)&&r.m1(o));/* hs-xsignals: xSignal-scoped rules match xSignals (xsignals.js) */
      if(i>=0)groups[i].nets.push(net);
    }
    for(const g of groups){
      g.nets.sort(cmp);const inGroup=new Set(g.nets);
      g.pairs=[...R.pairs.values()].filter(p=>inGroup.has(p.positive)&&inGroup.has(p.negative)).map(p=>({...p}));
    }
    const out=groups.filter(g=>g.nets.length);
    cache.set(cKey,{nets,groups:out});
    return out;
  }
  function boardNets(board,set,indexed){
    const names=new Set(indexed);
    if(!indexed)for(const i of board?.items||[]){if(i.net)names.add(i.net);for(const n of Object.values(i.pinNets||{}))if(n)names.add(n);}
    for(const p of set?.diffPairs||[]){names.add(p.positive);names.add(p.negative);}
    for(const m of Object.values(set?.netClasses||{}))for(const n of m)names.add(n);
    return [...names].sort(cmp);
  }
  // Candidate pairs from net names, as Altium's "Create from nets": net-intent.js (WaffleNetIntent.pairs)
  // when it is loaded, else the suffix table below (one release, for worker bundles and old runners).
  // Only {name, positive, negative} leaves here, so nothing else is written into rules.diffPairs.
  const SUFFIXES=[["_DP","_DN"],["_dp","_dn"],["_P","_N"],["_p","_n"],["+","-"],["P","N"],["p","n"]];
  function detectDiffPairs(nets,existing=[]){
    const N=globalThis.WaffleNetIntent;
    if(N?.pairs){try{return N.pairs(nets,existing).map(({name,positive,negative})=>({name,positive,negative}));}catch{/* the suffix table */}}
    return legacyDetect(nets,existing);
  }
  function legacyDetect(nets,existing=[]){
    const all=new Set(nets),used=new Set(existing.flatMap(p=>[p.positive,p.negative])),names=new Set(existing.map(p=>p.name)),out=[];
    for(const net of [...all].sort(cmp)){
      if(used.has(net))continue;
      for(const [pos,neg] of SUFFIXES){
        if(!net.endsWith(pos)||net.length<=pos.length)continue;
        const base=net.slice(0,-pos.length),other=base+neg;
        if(!all.has(other)||used.has(other))continue;
        let name=base.replace(/[_\-.]+$/,"")||base,n=1;
        while(names.has(name))name=base+"_"+(n++);
        names.add(name);used.add(net);used.add(other);out.push({name,positive:net,negative:other});break;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- mask and paste expansion
  // WaffleRules.expansion(board,"solder"|"paste",item,{parent,layer,project,rules}) -> mm.
  // item is a board pad or via, or a footprint pad with `parent` set to its part.
  // A numeric item.maskExpansion / item.pasteExpansion overrides the rules. With no
  // matching rule, solder mask is 0.1016 mm (4 mil) and paste is 0.
  function maskRuleResolver(board,kind,options={}){
    const type=kind==="paste"?"pasteMask":kind==="solder"||kind==="mask"?"solderMask":fail("Choose solder or paste expansion.");
    const R=compile(migrate(options.rules??stored(board,options.project)),{doc:board,project:options.project,explicit:options.rules!=null});
    return (item,parent=null,layer)=>{
      const net=parent&&item.kind!=="via"&&parent.pinNets&&own(parent.pinNets,item.number)?parent.pinNets[item.number]:item?.net||"";
      const l=layer||item?.layer||(item?.drill>0||item?.kind==="via"?"Multi":parent?.layer||"Top");
      // Footprint pads have no kind property. A missing kind would match both IsVia and IsPad.
      const at=Number.isFinite(item.x)&&Number.isFinite(item.y)?(parent?A.world([item.x,item.y],parent):[item.x,item.y]):null;
      return R.first(type,{id:parent?.id||item.id,item,parent,net,at,kind:item.kind||"pad",drill:item.drill||0,plated:item.plated!==false,diameter:item.diameter,
        component:parent?.ref,pin:item.number,layer:l,span:sideSpan(l)});
    };
  }
  function expansionResolver(board,kind,options={}){
    const resolve=maskRuleResolver(board,kind,options),paste=kind==="paste",field=paste?"pasteExpansion":"maskExpansion";
    return (item,parent=null,layer)=>{
      if(Number.isFinite(item?.[field]))return item[field];
      return resolve(item,parent,layer)?.expansion??(paste?0:DEFAULT_SOLDER);
    };
  }
  const expansion=(board,kind,item,options={})=>expansionResolver(board,kind,options)(item,options.parent||null,options.layer);

  // ---------------------------------------------------------------- geometry
  const {closestSegments,inRing,orient,projectPointOnSegment:project}=globalThis.WaffleGeometry;
  const dist=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
  function containsConvex(p,poly) {
    if(poly.length<3)return false;
    let pos=false,neg=false;
    for(let n=0;n<poly.length;n++) {
      const side=orient(poly[n],poly[(n+1)%poly.length],p);
      if(side>EPS)pos=true;if(side< -EPS)neg=true;
      if(pos&&neg)return false;
    }
    return pos||neg;
  }
  function edges(core) {
    if(core.length<=2)return [[core[0],core[core.length-1]]];
    return core.map((p,n)=>[p,core[(n+1)%core.length]]);
  }
  // A feature's sides k = 0 .. sideCount(f)-1, from sideA(f,k) to sideB(f,k), read from its core as edges(core)
  // lists them (a closed ring; a core of one or two points is one segment): a feature keeps no list of them.
  const sideCount=f=>f.core.length<=2?1:f.core.length;
  const sideA=(f,k)=>f.core[f.core.length<=2?0:k];
  const sideB=(f,k)=>{const c=f.core,n=c.length;return n<=2?c[n-1]:c[(k+1)%n];};
  const mid=(a,b)=>[(a[0]+b[0])/2,(a[1]+b[1])/2];
  // Copper wholly inside a drill is measured to the hole wall: bore is the drill radius around
  // boreAxis (the drill centre, or a slot's two centres as A.drillCore gives them; connectivity.js inBore).
  function boreGap(owner,other){
    if(!owner.bore)return null;
    const axis=owner.boreAxis||[owner.at],a=axis[0],b=axis.at(-1);
    let far=null,foot=a,distance=-Infinity;
    for(const p of other.core){
      const q=project(p,a,b),d=dist(q,p);
      if(d>distance){distance=d;far=p;foot=q;}
    }
    const extent=distance+other.radius,d=owner.bore-extent;
    if(d<=0)return null;
    const c=foot, l=Math.hypot(b[0]-a[0],b[1]-a[1]), direction=distance>EPS?[ (far[0]-c[0])/distance, (far[1]-c[1])/distance ]:l>EPS?[ -(b[1]-a[1])/l, (b[0]-a[0])/l ]:[1,0];
    const offset=(owner.bore+extent)/2;
    return {d,at:[c[0]+offset*direction[0],c[1]+offset*direction[1]],
      pa:[c[0]+owner.bore*direction[0],c[1]+owner.bore*direction[1]],
      pb:[far[0]+other.radius*direction[0],far[1]+other.radius*direction[1]]};
  }
  // Features are convex cores grown by a radius: track capsules, via and round
  // pad discs, obround pads, rotated (rounded) rectangles and octagons.
  function gap(a,b){
    const bore=boreGap(a,b)||boreGap(b,a);
    if(bore)return bore;
    if(containsConvex(a.core[0],b.core))return {d:0,at:a.core[0]};
    if(containsConvex(b.core[0],a.core))return {d:0,at:b.core[0]};
    let best=null;const touch=a.radius+b.radius;
    const na=sideCount(a),nb=sideCount(b);
    outer:for(let i=0;i<na;i++){const p=sideA(a,i),q=sideB(a,i);for(let j=0;j<nb;j++){
      const c=closestSegments(p,q,sideA(b,j),sideB(b,j));if(!best||c.d<best.d){best=c;if(c.d<=touch)break outer;}
    }}
    return {d:Math.max(0,best.d-touch),at:mid(best.pa,best.pb)};
  }
  // One feature of base's object from its pieces: the first piece's geometry and the box of all of them. A
  // piece is read for its geometry alone (core, radius, box, and a bore: pieceGap, the pour and certificate
  // checks), so one made by bare() carries no copy of its object's fields.
  function compound(base,parts){
    if(parts.length===1)return {...base,...parts[0]};
    const box=[Infinity,Infinity,-Infinity,-Infinity];
    for(const f of parts){box[0]=Math.min(box[0],f.box[0]);box[1]=Math.min(box[1],f.box[1]);box[2]=Math.max(box[2],f.box[2]);box[3]=Math.max(box[3],f.box[3]);}
    return {...base,...parts[0],box,pieces:parts};
  }
  // A mask opening as one feature, without its land's pieces: a custom land's outline (which may be
  // non-convex) as its convex pieces, else its core grown by its radius. null: not a simple polygon.
  function openingFeature(base,shape,custom){
    const clean={...base,pieces:undefined};
    if(!custom)return feature(clean,shape.core,shape.radius);
    const parts=fillPieces(shape.core);
    return parts?.length?compound(clean,parts.map(core=>feature(clean,core,shape.radius))):null;
  }
  // Gap between features, either of which may be a compound of convex pieces.
  function pieceGap(a,b,limit){
    if(!a.pieces&&!b.pieces)return gap(a,b);
    for(const [ink,other] of [[a,b],[b,a]]){
      if(!ink.regions)continue;
      for(const {core:[at]} of other.pieces||[other]){
        if(ink.regions.some(({outer,holes})=>inRing(at,outer)&&!holes.some(h=>inRing(at,h))))return {d:0,at};
      }
    }
    let best={d:Infinity,at:null};
    for(const p of a.pieces||[a])for(const q of b.pieces||[b]){
      const reach=Math.min(best.d,limit);
      if(p.box[0]-q.box[2]>=reach||q.box[0]-p.box[2]>=reach||p.box[1]-q.box[3]>=reach||q.box[1]-p.box[3]>=reach)continue;
      const g=gap(p,q);if(g.d<best.d){best=g;if(!g.d)return best;}
    }
    return best;
  }
  // Copper features that meet: on a shared layer, at no gap (what Clearance reports as 0 mm).
  const touching=(a,b)=>a.span[0]<=b.span[1]&&b.span[0]<=a.span[1]&&
    a.box[0]<=b.box[2]+EPS&&b.box[0]<=a.box[2]+EPS&&a.box[1]<=b.box[3]+EPS&&b.box[1]<=a.box[3]+EPS&&pieceGap(a,b,EPS).d<=EPS;
  // The nets a part's copper shapes of no net take (extract): owner maps each of their features to its shape; a shape
  // takes the net of the first land (lands: the part's netted pad copper, in pad order) it reaches through touching copper.
  function padNets(lands,owner){
    const L=lands.length,land=new Map(lands.map((f,i)=>[f,i])),node=f=>land.get(f)??L+owner.get(f),links=new Map();
    const link=(x,y)=>{const l=links.get(x);if(l)l.push(y);else links.set(x,[y]);};
    pairs([...lands,...owner.keys()],EPS,(a,b)=>{const x=node(a),y=node(b);if(x!==y&&(x>=L||y>=L)&&touching(a,b)){link(x,y);link(y,x);}});
    const nets=new Map();
    for(let i=0;i<L;i++){
      const queue=[i];
      for(let k=0;k<queue.length;k++)for(const y of links.get(queue[k])||[])if(y>=L&&!nets.has(y-L)){nets.set(y-L,lands[i].net);queue.push(y);}
    }
    return nets;
  }
  const bare=(core,radius)=>feature(null,core,radius);
  function feature(base,core,radius){
    const b=A.bounds(core);
    return {...base,core,radius,box:[b[0]-radius,b[1]-radius,b[2]+radius,b[3]+radius]};
  }
  function padCore(p,center,angle,expansion=0,mirror=false){
    const L=WaffleResolvedLand, nominal=L.geometry(p);
    const land=expansion&&nominal?WaffleLandContours.expand(nominal,expansion):nominal;
    if(!land)return null;
    const {core,r:radius}=L.core(land,center,angle,mirror);
    return {core,radius};
  }
  function slotRing(axis,drillRadius,lands,parent){
    let ring=Infinity;
    for(const land of lands){
      if(land.holeOnly || !(land.w>0&&land.h>0))continue;
      const {at,angle,mirror}=WaffleResolvedLand.place(land,parent);
      const shape=padCore(land,at,angle,0,mirror);
      if(!shape)continue;
      const {core,radius}=shape;
      if(core.length<3){
        const depth=Math.max(...axis.map(p=>A.nearSegment(p,core[0],core.at(-1))));
        ring=Math.min(ring,radius-depth-drillRadius);
      }else if(radius>0){
        const sides=edges(core);
        for(const p of axis){
          let distance=Infinity;
          for(const [a,b] of sides)distance=Math.min(distance,A.nearSegment(p,a,b));
          ring=Math.min(ring,radius+(inRing(p,core)?distance:-distance)-drillRadius);
        }
      }else{
        // A concave custom pad can contain both ends while its perimeter crosses the slot.
        if(!axis.every(p=>inRing(p,core)))return 0;
        for(const [a,b] of edges(core))ring=Math.min(ring,closestSegments(axis[0],axis[1],a,b).d-drillRadius);
      }
    }
    return Number.isFinite(ring)?ring:null;
  }
  function convex(points){
    if(points.length<3)return false;let sign=0;
    for(let i=0;i<points.length;i++){const o=orient(points[i],points[(i+1)%points.length],points[(i+2)%points.length]);
      if(Math.abs(o)<=EPS)continue;if(sign&&Math.sign(o)!==sign)return false;sign=Math.sign(o);}
    return sign!==0;
  }
  // Convex pieces covering a simple polygon (filled copper regions such as teardrops):
  // the polygon itself when convex, else ear-clipped triangles. null when the outline
  // is not a simple polygon (the pieces would not cover its area).
  function fillPieces(points){
    let pts=points.filter((p,n)=>!n||!A.same(p,points[n-1]));
    if(pts.length>3&&A.same(pts[0],pts.at(-1)))pts=pts.slice(0,-1);
    if(pts.length<3)return null;
    if(convex(pts))return [pts];
    let area=0;for(let n=0;n<pts.length;n++){const a=pts[n],b=pts[(n+1)%pts.length];area+=a[0]*b[1]-b[0]*a[1];}
    if(!(Math.abs(area)>1e-12))return null;
    const triangles=A.triangulateRing(pts,area,"complete");
    return triangles && A.mergeConvex(triangles,convex);
  }
  // A filled outline as one feature: its convex pieces grown by radius, or for an exact region with
  // cutouts its edges (the outer ones grown by edge) with the rings pieceGap tests containment in.
  // pts: the outline in board coordinates. null when the outline is not a simple polygon.
  function filled(base,i,pts,parent,radius,edge){
    if(i.regionShape&&!globalThis.WaffleBoardShape&&typeof require==="function")require("../../kernel/geometry/board-shape-core.js");
    const S=globalThis.WaffleBoardShape,exact=i.regionShape&&S?.regionOf(i);
    if(exact?.cutouts?.length){
      const project=loop=>{
        const points=S.flattenContour(loop,.001);
        return parent?points.map(p=>A.world(p,parent)):points;
      };
      const outer=project(exact.contour),holes=exact.cutouts.map(project);
      const pieces=[...edges(outer).map(core=>bare(core,edge)),
        ...holes.flatMap(loop=>edges(loop).map(core=>bare(core,0)))];
      return {...compound(base,pieces),regions:[{outer,holes}]};
    }
    const pieces=fillPieces(pts);
    return pieces&&compound(base,pieces.map(piece=>bare(piece,radius)));
  }
  // Distance from segment p-q to a filled polygon (0 when they overlap).
  function polygonDistance(p,q,poly){
    if(inRing(p,poly)||inRing(q,poly))return 0;
    let d=Infinity;
    for(let i=0;i<poly.length;i++){d=Math.min(d,closestSegments(p,q,poly[i],poly[(i+1)%poly.length]).d);if(!d)break;}
    return d;
  }
  // Teardrops (teardrops.js) that no longer belong to the track and the pad or via
  // they were made for: either is gone, changed net or layer, or moved away.
  // Returns [{id, reason, at, layer, net, locked}].
  // o.drops, o.byId: the teardrops to check and a lookup of the board's objects by id, from a caller
  // that keeps both (pcb-edit.js after an edit); otherwise the board is read.
  function staleTeardrops(doc,defs,o){
    const drops=o?.drops||(doc.items||[]).filter(i=>i.kind==="graphic"&&i.teardrop===true);
    if(!drops.length)return [];
    const byId=o?.byId||new Map(doc.items.map(i=>[i.id,i])),out=[];
    for(const t of drops){
      const reason=teardropFault(t,byId,defs);
      if(reason)out.push({id:t.id,reason,at:Array.isArray(t.points?.[0])?t.points[0].slice():null,layer:t.layer,net:t.net||"",locked:t.locked===true});
    }
    return out;
  }
  function teardropFault(t,byId,defs){
    const poly=t.points,net=t.net||"";
    if(!Array.isArray(poly)||poly.length<3)return "its outline is invalid";
    const tr=byId.get(t.teardropTrack);
    if(!tr||tr.kind!=="track"||!Array.isArray(tr.points)||tr.points.length<2)return "its track was removed";
    if((tr.net||"")!==net)return "its track changed net";
    if(tr.layer!==t.layer)return "its track changed layer";
    // teardrops.js outlines run flank, tail (two points on the track edges), flank: the tail's
    // midpoint lies on the track centreline and both flanks start inside the land.
    const n=poly.length,tail=n%2===0&&n>=4?mid(poly[n/2-1],poly[n/2]):null,TOL=2e-3;
    const near=(p,line,tol)=>{for(let k=1;k<line.length;k++)if(dist(p,project(p,line[k-1],line[k]))<=tol)return true;return false;};
    if(tail?!near(tail,tr.points,TOL):![[tr.points[0],tr.points[1]],[tr.points.at(-1),tr.points.at(-2)]].some(([p,q])=>polygonDistance(p,q,poly)<=(tr.width||0)/2+1e-3))return "its track moved";
    const anchor=String(t.teardropAnchor??"");
    if(anchor.includes("@")){
      const s=byId.get(anchor.slice(0,anchor.indexOf("@")));
      if(!s||s.kind!=="track"||!Array.isArray(s.points))return "its junction track was removed";
      if((s.net||"")!==net||s.layer!==t.layer)return "its junction track changed net or layer";
      return [poly[0],poly.at(-1)].every(p=>near(p,s.points,(s.width||0)*.7+TOL))?null:"its junction track moved";
    }
    let at,r,padNet,span;
    const k=anchor.indexOf(":"),it=k<0?byId.get(anchor):byId.get(anchor.slice(0,k));
    if(!it)return "its pad or via was removed";
    if(k<0){
      if(it.kind!=="via"&&it.kind!=="pad")return "its pad or via was removed";
      at=[it.x,it.y];r=it.kind==="via"?(it.diameter||0)/2:Math.min(it.w||0,it.h||0)/2;padNet=it.net||"";span=layerSpan(it,null);
    }else{
      const number=anchor.slice(k+1),pad=it.kind==="part"&&A.placedFootprint(defs,it)?.pads?.find(p=>String(p.number)===number);
      if(!pad)return "its pad was removed";
      at=A.world([pad.x,pad.y],it);r=Math.min(pad.w||0,pad.h||0)/2;
      padNet=(it.pinNets&&own(it.pinNets,pad.number)?it.pinNets[pad.number]:pad.net)||"";span=layerSpan({...pad,kind:"pad"},it);
    }
    if(padNet!==net)return "its pad or via changed net";
    const li=copperIndex(t.layer);
    if(!span||li==null||li<span[0]||li>span[1])return "its pad or via is no longer on "+layerLabel(t.layer);
    if(dist(poly[0],at)>r+TOL||dist(poly.at(-1),at)>r+TOL)return "its pad or via moved";
    return null;
  }
  function layerSpan(i,parent) {
    const PCB=globalThis.WafflePCBAppearance;
    return i.kind==="via" ? PCB.copperSpan(i) || [0,127] : sideSpan(PCB.padLayer(parent,i),true);
  }
  const copperNet=(i,parent)=>parent&&i.kind==="pad"&&parent.pinNets&&own(parent.pinNets,i.number)?parent.pinNets[i.number]:i.net||"";
  // Common rule-query subject for a physical copper feature, independent of the checker or pour solver.
  function copperSubject(i,parent,kind,at){
    const net=copperNet(i,parent);
    kind=kind||(i.kind==="polygon"?"polygon":i.kind==="pad"||i.kind==="via"?i.kind:i.fill?i.fillRect?"fill":"region":i.arc?"arc":"track");
    const ck=kind==="pad"?i.drill>0?"th":"smd":kind==="polygon"?"poly":kind;
    const o={id:parent?.id||i.id,item:i,parent,net,layer:i.layer||null,span:layerSpan(i,parent),component:parent?.ref,kind,ck};
    if(parent)o.part=parent;
    if(kind==="pad")Object.assign(o,{pin:i.number!=null?String(i.number):undefined,drill:i.drill||0,plated:i.plated!==false,padKind:ck});
    else if(kind==="via")Object.assign(o,{drill:i.drill||0,diameter:i.diameter});
    else if(kind==="polygon"){
      o.polygon=i.name||"";
      const points=i.points||i.outline;if(points?.length){o.box=A.bounds(points);o.at=points[0];}
      else if(i.bounds)o.box=i.bounds;
    }
    else if(kind==="track"||kind==="arc")o.width=i.width;
    else if(i.teardrop)o.teardrop=true;
    if(at)o.at=at;
    return o;
  }
  const SILK=new Set(["Silk","Bottom silk"]);
  // A stroked path as features on base: a piece per segment (a dot for a single point).
  function inkStroke(out,base,points,width,closed=false){
    const r=width/2;
    if(points.length===1)out.push(feature(base,points,r));
    for(let n=1;n<points.length;n++)out.push(feature(base,[points[n-1],points[n]],r));
    if(closed&&points.length>1&&!A.same(points[0],points.at(-1)))out.push(feature(base,[points.at(-1),points[0]],r));
  }
  // A text's plotted ink (WafflePCBText physicalInk or placedInk, as fabrication outputs plot it) as features
  // on base: a piece per stroke segment, and each filled glyph as its outline's edges with the glyph itself
  // (regions: pieceGap tests what lies inside it).
  function textInk(base,ink){
    const strokes=[],glyphs=[];
    for(const path of ink.strokes)inkStroke(strokes,base,path.points,path.width);
    for(const {outer,holes} of ink.polygons){
      if(outer.length<3)continue;
      const edges=[];
      for(const ring of [outer,...holes])inkStroke(edges,base,ring,0,true);
      glyphs.push({...compound(base,edges),regions:[{outer,holes}]});
    }
    return {strokes,glyphs,substituted:!!(ink.unsupported||ink.fallback)};
  }

  // One pass over the board: copper features for clearance, tracks, vias,
  // holes, pad mask openings and overlay features. Copper of no net (a free pad, a netless track, via or copper
  // graphic, text on a copper layer) carries the net "": Clearance measures it against every net's copper and
  // not against other copper of no net, whose conductors are unknown.
  // options.copperOnly: the copper and the holes alone (pour clearance).
  // options.project: the project text resolves its fields in (copper text).
  function extract(doc,defs,options={}){
    const geo={copper:[],tracks:[],vias:[],holes:[],pads:[],testpoints:[],silk:[],unassigned:0,excluded:0,silkText:0,overlay:0,objects:0};
    const physical=options.physical===true, copperOnly=options.copperOnly===true, holesOnly=options.holesOnly===true, noSilk=copperOnly||options.silk===false;
    const VS=globalThis.WaffleViaStack;let viaKeys=null;
    function stackLayers(kind){
      const read=()=>kind==="via"?VS.keysOf(doc,null,defs):boardLayers(doc);
      return options.stackKeys?(options.stackKeys[kind]??=read()):(viaKeys??=read());
    }
    const spanName=sp=>sp[0]===sp[1]?layerLabel(sp[0]===0?"Top":sp[0]===127?"Bottom":"Inner "+sp[0]):sp[0]===0&&sp[1]===127?layerLabel("Multi"):layerLabel(sp[0]===0?"Top":"Inner "+sp[0])+"–"+layerLabel(sp[1]===127?"Bottom":"Inner "+sp[1]);
    const stackedPad=i=>i.padStack&&(i.stackMode==="tmb"||i.stackMode==="full");
    function copper(i,parent,slot,padCount){
      if(holesOnly&&!(i.drill>0))return;
      // A drilled pad on a layer the board does not have (an import's "Multi-Layer") is a hole through it; one
      // put on a non-copper layer of the board (a mechanical layer) is not copper.
      const PCB=globalThis.WafflePCBAppearance,named=layerSpan(i,parent);
      const sp=named||(i.kind==="pad"&&i.drill>0&&!PCB.layerKeys([]).includes(PCB.padLayer(parent,i))?[0,127]:null);if(!sp)return;
      const obj=geo.objects++;
      const subject=copperSubject(i,parent),{id,net}=subject;
      if(!named)subject.span=sp;
      const what=i.kind==="track"?"Track":i.kind==="via"?"Via":"Pad "+(parent?parent.ref+"-":"")+(i.number||"?");
      const label=what+" ("+spanName(sp)+")"+(net?" "+net:"");
      const base={...subject,obj,label};
      if((physical||options.padSlots)&&i.kind==="pad"&&Number.isSafeInteger(slot))base.padIndex=slot;
      if(i.kind==="track"){
        const points=WaffleGeometryCurves.pathPoints(i,.001),pts=parent?points.map(p=>A.world(p,parent)):points;
        if(!copperOnly&&!parent&&!slot)geo.tracks.push({...base,item:i,points:pts,width:i.width,at:pts.length>1?mid(pts[0],pts[1]):pts[0]});
        if(!net)geo.unassigned++;
        if(!(i.width>0)||pts.length<2){geo.excluded++;return;}
        for(let n=1;n<pts.length;n++)geo.copper.push(feature(base,[pts[n-1],pts[n]],i.width/2));
        if(i.closed&&!A.same(pts[0],pts.at(-1)))geo.copper.push(feature(base,[pts.at(-1),pts[0]],i.width/2));
        return;
      }
      const center=PCB.padCenter(i,parent);base.at=center;
      if(!holesOnly&&options.planeHoles&&i.drill>0){
        base.planeHole=feature({},PCB.padDrillCore(i,parent,center),i.drill/2);
      }
      const fabTP=parent?.padFabTestpoints?.[i.number]??i.fabTestpoint;
      if(!holesOnly&&!copperOnly&&fabTP)geo.testpoints.push({...base,item:fabTP===i.fabTestpoint?i:{...i,fabTestpoint:fabTP}});
      if(i.kind==="via"){
        const viaStack=i.stackMode&&VS?stackLayers("via"):null;
        if(!copperOnly&&!parent&&!holesOnly)geo.vias.push({...base,item:i});
        // Via stacks (viastack.js): the ring is checked on the smallest land of the span.
        const land=i.stackMode&&VS?VS.minDiameter(i,viaStack):i.diameter;
        if(i.drill>0)geo.holes.push(feature({...base,ck:"hole",item:i,ring:land>0?(land-i.drill)/2:null,what:"Via"},[center],i.drill/2));
        if(holesOnly)return;
        if(!net)geo.unassigned++;
        const copperVia=i.drill>0?{...base,bore:i.drill/2}:base;
        if(VS&&(i.stackMode&&i.stackMode!=="simple"||i.backdrill||i.shape&&i.shape!=="round")){
          for(const layer of stackLayers("via")){
            const land=VS.padOn(i,layer);if(!(land.diameter>0))continue;
            const idx=copperIndex(layer),g=padCore({w:land.diameter,h:land.diameter,shape:land.shape},center,0);
            if(g)geo.copper.push(feature({...copperVia,span:[idx,idx]},g.core,g.radius));
          }
        }else geo.copper.push(feature(copperVia,[center],i.diameter/2));
        return;
      }
      // The pad's physical drill spans the stack. Each authored land belongs only to its copper layer.
      let lands=named?[i]:[];
      if(named&&stackedPad(i)){
        const layers=sp[0]===sp[1]?[i.layer]:stackLayers("pad");
        lands=layers.map(layer=>{
          return {...WaffleResolvedLand.effective(i,layer),layer};
        });
      }
      const widths=lands.filter(p=>!p.holeOnly&&p.w>0&&p.h>0).map(p=>Math.min(p.w,p.h));
      const size=widths.length?Math.min(...widths):0;
      if(i.drill>0){
        const axis=PCB.padDrillCore(i,parent,center);
        const ring=base.plated&&i.drill<size-EPS
          ?axis.length===2?slotRing(axis,i.drill/2,lands,parent):(size-i.drill)/2
          :null;
        geo.holes.push(feature({...base,ck:"hole",item:i,ring,
          what:"Pad",...(parent?{padIndex:slot,padCount}:null)},axis,i.drill/2));
      }
      if(!net&&widths.some(w=>!i.drill||i.drill<w-EPS))geo.unassigned++;
      if(holesOnly)return;
      // The drill (round or slotted) is void in every land, as for a via's bore. An unplated land is
      // copper of the pad's net (none when the pad has none), as connectivity.js sees it, so a track of
      // another net is a clearance hit and a short; its lands are not joined by a barrel there.
      const bored=i.drill>0?{bore:i.drill/2,boreAxis:PCB.padDrillCore(i,parent,center)}:null;
      for(const land of lands){
        const face=land===i?base:{...base,layer:land.layer,span:sideSpan(land.layer)};
        if(land.holeOnly||!(land.w>0&&land.h>0)){
          if(!copperOnly&&i.drill>0)geo.pads.push(feature({...face,parent,item:land,maskOnly:true},[center],0));
          continue;
        }
        if(i.drill>=Math.min(land.w,land.h)-EPS)continue;
        const {at,angle:turn,mirror}=WaffleResolvedLand.place(land,parent);
        const shape=padCore(land,at,turn,0,mirror);
        const pad={...face,at,parent,item:land};
        let f=shape&&feature(pad,shape.core,shape.radius);
        if(f&&WaffleResolvedLand.shape(land.shape,land.w,land.h)==="custom"){
          const pieces=fillPieces(shape.core);
          f=pieces?compound(pad,pieces.map(core=>feature(pad,core,0))):null;
        }
        if(!f){geo.excluded++;continue;}
        if(!copperOnly)geo.pads.push(f);
        geo.copper.push(f.pieces?bored?compound(f,f.pieces.map(q=>({...q,...bored}))):f:feature({...face,at,...bored},shape.core,shape.radius));
      }
    }
    function silk(item,layer,owner,parent,label){
      const C=WaffleGeometryCurves, width=Math.max(0,item.width||0), r=width/2;
      const source=item.regionShape&&!globalThis.WaffleBoardShape?{...item,regionShape:null}:item;
      C.artworkInk(source,width,(ink,kind)=>{
        if(kind==="outline")return;
        const obj=geo.objects++;geo.overlay++;
        if(noSilk)return;
        const circle=kind==="disk"||kind==="ring";
        let points=item.points;
        // The old clearance checks use authored path vertices and a 24-facet circle.
        if(circle){
          const edge=kind==="disk"?ink.islands[0].outer[0]:ink.centerline[0];
          points=C.project([{...edge,radius:item.r,sweep:-360}],item.r,{minSegments:24,maxSegments:24}).slice(0,-1);
        }
        if(parent)points=points.map(p=>A.world(p,parent));
        const side=layer==="Silk"?0:127,base={obj,id:owner,group:owner,free:!parent,layer,side,net:"",span:[side,side],label};
        // A filled overlay graphic is ink over its whole area, as Altium's overlay regions are.
        const area=item.fill&&filled(base,item,points,parent,r,r);
        if(area){geo.silk.push(area);return;}
        for(let n=1;n<points.length;n++)geo.silk.push(feature(base,[points[n-1],points[n]],r));
        if((circle||item.closed||item.fill)&&points.length>2&&!A.same(points[0],points.at(-1)))geo.silk.push(feature(base,[points.at(-1),points[0]],r));
      });
    }
    // Text on a copper layer is copper of no net: its plotted ink, the pieces of one object. Which texts an
    // object prints, on which layers, is WafflePCBText.placedTexts' (resolved geometry reads the same).
    const onCopper=layer=>copperIndex(layer)!=null;
    function copperTexts(item){
      if(holesOnly)return;
      const T=globalThis.WafflePCBText;
      if(!T){if(item.kind==="label"&&onCopper(item.layer))geo.excluded++;return;}
      const parent=item.kind==="part"?item:null;
      for(const placed of T.placedTexts(item,doc,defs,onCopper)){
        const obj=geo.objects++;
        if(copperOnly)continue;
        const lettered=T.placedInk(placed,doc,options.project);
        if(!lettered)continue;
        const {source,layer}=placed,idx=copperIndex(layer);
        const base={...copperSubject(source,parent,"text"),obj,layer,span:[idx,idx],
          label:"Text "+JSON.stringify(source.text)+(parent?" "+parent.ref:"")+" ("+layerLabel(layer)+")"};
        const ink=textInk(base,lettered.ink);
        geo.copper.push(...ink.strokes,...ink.glyphs);
      }
    }
    function shape(s,parent,index){
      if(s.keepout||s.cutout)return;
      const layer=WafflePCBAppearance.shapeLayer(parent,s);
      if(SILK.has(layer)){
        if(s.kind==="text"){geo.silkText++;return;}
        silk(s,layer,parent.id,parent,"Overlay "+parent.ref+" ("+layerLabel(layer)+")");
        return;
      }
      if(s.kind==="text"){if(!globalThis.WafflePCBText&&onCopper(layer))geo.excluded++;return;}
      if(!s.layer||copperIndex(s.layer)==null&&s.layer!=="Multi")return;
      if(s.points&&!s.fill&&s.width>0)copper({...s,kind:"track"},parent,"shape"+index);
      else if(s.fill&&s.points?.length>2)region(s,parent);else geo.excluded++;
    }
    // Filled copper (teardrops, copper graphics): the real filled area, as convex pieces
    // of one object, so clearance sees copper anywhere inside the outline.
    function region(i,parent){
      const sp=layerSpan({...i,kind:"region"},parent);if(!sp)return;
      const net=i.net||"",obj=geo.objects++;
      const pts=parent?i.points.map(p=>A.world(p,parent)):i.points;
      const subject=copperSubject(i,parent,i.fillRect?"fill":"region",pts[0]),kind=subject.kind;
      const base={...subject,obj,label:(i.teardrop?"Teardrop":kind==="fill"?"Copper fill":"Copper region")+" ("+spanName(sp)+")"+(net?" "+net:""),region:true};
      if(!net)geo.unassigned++;
      const r=Math.max(0,(i.width||0)/2);
      const area=filled(base,i,pts,parent,r,i.strokeOutline?r:0);
      if(area){geo.copper.push(area);return;}
      // Not a simple polygon: check its outline and report it as unchecked fill.
      geo.excluded++;
      if(physical)return;
      for(let n=0;n<pts.length;n++)geo.copper.push(feature(base,[pts[n],pts[(n+1)%pts.length]],r));
    }
    for(const item of options.items??doc.items) {
      if(holesOnly&&!["via","pad","part"].includes(item.kind))continue;
      if(["track","via","pad"].includes(item.kind))copper(item,null,null);
      else if(item.kind==="graphic"&&item.keepout!==true){
        if(SILK.has(item.layer))silk(item,item.layer,item.id,null,"Overlay line ("+layerLabel(item.layer)+")");
        else if(copperIndex(item.layer)!=null||item.layer==="Multi"){if(item.points&&!item.fill&&item.width>0)copper({...item,kind:"track"},null,"graphic");else if(item.fill&&item.points?.length>2)region(item,null);else geo.excluded++;}
      }
      else if(item.kind==="label"){
        if(SILK.has(item.layer))geo.silkText++;
        else copperTexts(item);
      }
      else if(item.kind==="part") {
        const fp=A.placedFootprint(defs,item,doc),first=geo.copper.length;
        (fp?.pads||[]).forEach((p,n,pads)=>{if(!holesOnly||p.drill>0)copper({...p,kind:"pad"},item,n,pads.length);});
        if(holesOnly)continue;
        // Net-tie bridge copper (net-ties.js) carries the tie's first net, so other nets keep their clearance from it.
        // Other footprint copper of no net is the copper of the part's pad it reaches, directly or through the part's
        // other shapes (an antenna drawn as segments leaving its feed pad, a tab over a pad), as connectivity joins
        // them; reaching none, it stays of no net. The shapes are read once of no net, and again with their nets.
        const tie=globalThis.WaffleNetTies?.bridgeNet(item,defs),shapes=fp?.shapes||[],lands=geo.copper.slice(first).filter(f=>f.net);
        if(tie||!lands.length)shapes.forEach((s,j)=>shape(tie&&!s.net&&s.layer?{...s,net:tie}:s,item,j));
        else{
          const {objects,unassigned,excluded}=geo,at=geo.copper.length,owner=new Map();
          shapes.forEach((s,j)=>{const k=geo.copper.length;shape(s,item,j);if(!s.net&&s.layer)for(const f of geo.copper.slice(k))owner.set(f,j);});
          const nets=owner.size?padNets(lands,owner):null;
          if(nets?.size){
            Object.assign(geo,{objects,unassigned,excluded});geo.copper.length=at;
            shapes.forEach((s,j)=>shape(nets.has(j)?{...s,net:nets.get(j)}:s,item,j));
          }
        }
        copperTexts(item);
      }
    }
    return geo;
  }
  // Build physical legend ink per board primitive, keeping strokes and contours
  // together under one owner/slot. Layer and kind describe the ink, not the part.
  function legendInk(doc,defs,project,start=0,textOnly=false){
    const PCB=globalThis.WafflePCBAppearance,S=globalThis.WaffleBoardShape;
    const {flatten,artworkInk,artworkFrame,placeEdge}=WaffleGeometryCurves;
    const features=[];
    let unavailable=0;
    function collect(item,layer,owner,frame,slot){
      if(!SILK.has(layer)||item.keepout||item.cutout)return;
      const text=item.kind==="text"||item.kind==="label";
      if(textOnly&&!text)return;
      const place=p=>frame?A.world(p,frame):p;
      const pieces=[],regions=[];
      const add=(core,radius)=>pieces.push(feature({},core,radius));
      const stroke=(points,width,closed)=>inkStroke(pieces,{},points,width,closed);
      function fill(outer,holes=[]){
        if(outer.length<3)return;
        regions.push({outer,holes});
        for(const ring of [outer,...holes])stroke(ring,0,true);
      }
      const width=item.width>0?item.width:frame ? .15 : .18;
      let kind;
      if(text){
        kind="text";
        if(!item.text)return;
        const T=globalThis.WafflePCBText;
        if(!T){unavailable++;return;}
        const ink=textInk({},T.physicalInk(item,doc,project,{frame,layer}));
        if(ink.substituted)unavailable++;
        pieces.push(...ink.strokes);
        for(const glyph of ink.glyphs){pieces.push(...glyph.pieces||[glyph]);regions.push(...glyph.regions);}
      }else if(item.dimension){
        // Dimensions aren't independent tracks or text. Retain their scope as dimensions.
        if(item.dimension.export!==false)unavailable++;
        return;
      }else if(item.kind==="pad"||slot?.startsWith("pad:")){
        kind="pad";
        if(item.drill>0)return;
        const pad=padCore(item,[item.x,item.y],item.angle||0);
        if(!pad){unavailable++;return;}
        add(pad.core.map(place),pad.radius);
      }else{
        const source=item.regionShape&&!S?{...item,regionShape:null}:item;
        const transform=frame&&artworkFrame(frame);
        // Source contours can have rounded joints. Project their edges separately.
        const contour=(edges,closed)=>edges.flatMap((edge,n)=>{
          const points=edge.kind==="line"?[place(edge.a),place(edge.b)]:flatten([placeEdge(edge,transform)],EPS);
          return closed||n<edges.length-1?points.slice(0,-1):points;
        });
        if(!artworkInk(source,width,(ink,variant,analytic)=>{
          if(variant==="disk"){
            const [edge]=ink.islands[0].outer;
            kind="fill";add([place(edge.center)],edge.radius);
          }else{
            if(variant!=="outline")kind=analytic?(ink.kind==="stroke"?"arc":"region"):
              item.fill?(item.regionShape?"region":"fill"):"track";
            const closed=variant==="outline";
            if(ink.kind==="stroke")stroke(contour(ink.centerline,closed),ink.width,closed);
            else for(const {outer,holes} of ink.islands)fill(contour(outer,true),holes.map(ring=>contour(ring,true)));
          }
        },shape=>!shape.fill||shape.points.length>=3||shape.strokeOutline&&shape.width>0?shape:null))unavailable++;
      }
      if(!pieces.length)return;
      const side=layer==="Silk"?0:127,group=owner.id;
      const label=(kind==="text"?"Overlay text "+JSON.stringify(item.text):"Overlay "+kind)+(owner.kind==="part"?" "+owner.ref:"")+" ("+layerLabel(layer)+")";
      const base={id:group,obj:start+features.length,group,free:owner.kind!=="part",item,parent:owner.kind==="part"?owner:null,
        kind,layer,side,net:"",component:owner.ref,label,slot,at:pieces[0].core[0]};
      features.push({...compound(base,pieces),...base,...(regions.length?{regions}:null)});
    }
    for(const item of doc.items){
      if(item.kind!=="part"){
        if(["label","graphic","track","pad"].includes(item.kind))
          collect(item,item.layer||(item.kind==="label"?"Silk":null),item,null,null);
        continue;
      }
      const def=defs.get(item.def),fp=A.placedFootprint(defs,item,doc);
      if(!fp)continue;
      (fp.shapes||[]).forEach((s,n)=>{
        const layer=PCB?.shapeLayer(item,s)??s.layer??(s.style==="silk"?(item.layer==="Bottom"?"Bottom silk":"Silk"):null);
        collect(s,layer,item,item,"shape:"+n);
      });
      if(!textOnly)(fp.pads||[]).forEach((pad,n)=>collect(pad,PCB?.padLayer(item,pad)??pad.layer,item,item,"pad:"+n));
      if(!PCB)continue;
      for(const row of PCB.partText(doc,item,def))
        collect(row.text,row.text.layer,item,null,row.kind==="annotation"?"label:"+row.index:"reference");
    }
    return {features,unavailable};
  }
  // Authoring checks use the rules' mask expansion rather than output-job defaults.
  function legendMaskCheck(doc,defs,R,ink,flag,notes){
    if(!ink.length)return 0;
    const M=globalThis.WaffleMaskOpenings,PCB=globalThis.WafflePCBAppearance;
    if(!M||!PCB){notes.push("Legend-to-mask clearance needs the solder mask openings module.");return 0;}
    const policy={maskExpansion:DEFAULT_SOLDER},openings=[];
    let maxExpansion=0;
    function padFeature(subject,profile){
      if(!(profile?.w>0&&profile.h>0))return null;
      const {core,r}=M.openingShape(profile,subject.at);
      return openingFeature(subject,{core,radius:r},profile.shape==="custom");
    }
    function collect(pad,parent,padIndex){
      if(!(pad.w>0&&pad.h>0))return;
      const layer=PCB.padLayer(parent,pad),drill=pad.drill||0;
      for(const face of M.padFaces(layer,drill,PCB.index(layer)>=0)){
        const side=face==="Top"?0:127;
        const effective=M.padLand(pad,face), land=M.placedProfile(effective,parent), place=WaffleResolvedLand.place(effective,parent);
        const subject={...copperSubject(pad,parent,"pad",place.at),item:pad,part:parent,
          net:PCB.padNet(pad,parent)||"",layer,side,padIndex,
          label:"Pad "+(parent?parent.ref+"-":"")+(pad.number||"?")+" ("+layerLabel(face)+")"};
        const rule=R.first("solderMask",{...subject,layer:face,span:[side,side]});
        const mask=M.pad(pad,parent,face,{find:()=>rule});
        if(!mask)continue;
        const expansion=mask.ownExpansion??mask.ruleExpansion??policy.maskExpansion;
        const opening=padFeature(subject,M.aperture(mask,land,policy));
        const copper=drill<Math.min(land.w,land.h)-EPS||pad.plotLand===true?padFeature(subject,land):null;
        // Native rules offset the copper outline by the authored expansion.
        // Explicit mask rules measure to the opening's actual flashed shape.
        const legacy=(mask.open||mask.ownExpansion!=null||!mask.ruleTent)&&M.expandPad(land,expansion)?copper:null;
        if(!opening&&!legacy)continue;
        const box=opening&&legacy?opening.box.map((x,i)=>i<2?Math.min(x,legacy.box[i]):Math.max(x,legacy.box[i])):(opening||legacy).box;
        openings.push({subject,box,side,legacy,expansion,opening,exposed:opening&&copper?(expansion<0?opening:copper):null});
        if(legacy)maxExpansion=Math.max(maxExpansion,expansion);
      }
    }
    for(const item of doc.items){
      if(item.kind==="pad")collect(item,null);
      if(item.kind==="part")PCB.readDefinition(defs,item.def,doc,item)?.footprint?.pads?.forEach((pad,n)=>collect(pad,item,n));
    }
    const reach=Math.max(...R.byType.silkToMask.map(rule=>rule.gap))+maxExpansion;
    return pairs(ink.concat(openings),reach,(text,pad)=>{
      if(text.side!==pad.side)return;
      const rule=R.either("silkToMask",pad.subject,text);
      if(!rule||!(rule.gap>0))return;
      const offset=rule.exposedCopper==null?pad.expansion:0;
      const surface=rule.exposedCopper==null?pad.legacy:rule.exposedCopper?pad.exposed:pad.opening;
      if(!surface||rule.gap+offset<=0)return;
      const separation=pieceGap(text,surface,rule.gap+offset),actual=Math.max(0,separation.d-offset);
      if(actual+EPS>=rule.gap)return;
      const anchor=[text.item.x,text.item.y];
      const textAt=text.parent&&text.slot!=="reference"?A.world(anchor,text.parent):anchor;
      const legendPrimitive=surface.padIndex==null?text.slot:(text.slot||"label")+"/pad:"+surface.padIndex;
      flag(rule,{id:text.id,otherId:surface.id,at:separation.at,otherAt:surface.at,actual,required:rule.gap,limit:"min",
        title:text.label+" ↔ "+(rule.exposedCopper?"exposed copper of ":"mask opening of ")+surface.label,
        text:text.item.text,textAt,layer:text.layer,padNumber:surface.pin,padIndex:surface.padIndex,
        ...(legendPrimitive?{subject:{legendPrimitive}}:null)});
    },ink.length);
  }

  const noLegend=()=>({features:[],unavailable:0});

  // Uniform-grid broad phase. Calls visit(a,b) once for each pair whose boxes are
  // within `reach`. Very large features are compared with every other feature.
  // split: F[0..split) and F[split..) are two sides; only pairs across them are visited, as
  // visit(first side, second side), in the order the whole list visits them, and only the second
  // side is indexed. owner: a Uint32Array, an owner per feature; a pair of one owner is not visited.
  function pairs(F,reach,visit,split=null,owner=null){
    const n=F.length,two=split!=null;if(n<2)return 0;
    const first=two?split:n,from=two?split:0,same=owner?(i,j)=>owner[i]===owner[j]:()=>false;
    const sample=[],stride=Math.max(1,Math.floor(n/1024));
    for(let i=0;i<n;i+=stride){const b=F[i].box;sample.push(Math.max(b[2]-b[0],b[3]-b[1]));}
    sample.sort((a,b)=>a-b);
    const size=Math.max(sample[Math.floor(sample.length*.75)]||0,reach,.05),OFF=1048576,SPAN=2097152;
    // The Rust/WebAssembly broad phase (engine-core.js) visits the same pairs in the same order. Two
    // sides or owners go to it only when it takes them (pairSides): an engine built before them
    // would return every pair. Its pairs are checked against both before any is visited (linear in
    // the pairs), which also guards a hand-edited or partly rebuilt engine whose flag and module disagree.
    const E=globalThis.WaffleEngine;
    if(n>=512&&E?.gridPairs&&(!two&&!owner||E.pairSides===true)){
      const boxes=new Float64Array(4*n);
      for(let i=0;i<n;i++){const b=F[i].box;boxes[4*i]=b[0];boxes[4*i+1]=b[1];boxes[4*i+2]=b[2];boxes[4*i+3]=b[3];}
      const p=two||owner?E.gridPairs(boxes,size,reach,split,owner):E.gridPairs(boxes,size,reach);
      let ok=!!p;
      if(ok&&(two||owner))for(let k=0;k<p.length;k+=2){if(two&&!(p[k]<split&&p[k+1]>=split)||same(p[k],p[k+1])){ok=false;break;}}
      if(ok){for(let k=0;k<p.length;k+=2)visit(F[p[k]],F[p[k+1]]);return p.length/2;}
    }
    const cells=new Map(),big=[],isBig=new Uint8Array(n),cell=v=>Math.floor(v/size);
    for(let i=0;i<n;i++){
      const b=F[i].box,x0=cell(b[0]),y0=cell(b[1]),x1=cell(b[2]),y1=cell(b[3]);
      if((x1-x0+1)*(y1-y0+1)>4096){big.push(i);isBig[i]=1;continue;}
      if(i<from)continue;
      for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){const k=(x+OFF)*SPAN+(y+OFF);let c=cells.get(k);if(!c)cells.set(k,c=[]);c.push(i);}
    }
    const stamp=new Int32Array(n).fill(-1);let candidates=0;
    const near=(a,o)=>!(o[0]-a[2]>reach||a[0]-o[2]>reach||o[1]-a[3]>reach||a[1]-o[3]>reach);
    for(let i=0;i<first;i++){
      if(isBig[i])continue;
      const b=F[i].box,x0=cell(b[0]-reach),y0=cell(b[1]-reach),x1=cell(b[2]+reach),y1=cell(b[3]+reach);
      for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
        const c=cells.get((x+OFF)*SPAN+(y+OFF));if(!c)continue;
        for(const j of c){if(j<=i||stamp[j]===i)continue;stamp[j]=i;if(same(i,j)||!near(b,F[j].box))continue;candidates++;visit(F[i],F[j]);}
      }
    }
    for(const i of big){
      const second=i>=first,lo=two&&!second?split:0,hi=second?split:n;
      for(let j=lo;j<hi;j++){
        if(j===i||isBig[j]&&j<i||same(i,j)||!near(F[i].box,F[j].box))continue;
        candidates++;if(second)visit(F[j],F[i]);else visit(F[i],F[j]);
      }
    }
    return candidates;
  }

  // ---------------------------------------------------------------- lengths
  function boardThickness(doc){
    try{const t=globalThis.WaffleStackup?.thickness?.(doc);if(Number.isFinite(t)&&t>0)return t;}catch{/* fall back to the board record */}
    return Number.isFinite(doc.thickness)&&doc.thickness>0?doc.thickness:null;
  }
  // Routed length per net: WaffleLength.netLengths (length-tuning.js), the one length engine, so Length
  // DRC reads the numbers the Length Manager, Delay DRC, the Constraint Manager and MCP show: pad to pad
  // for two-pad nets, else the total copper; via barrels between the copper layers they connect; die length.
  function netLengths(doc,defs,options={}){
    const L=globalThis.WaffleLength;if(!L?.netLengths)throw new Error("Net lengths need the length module (length-tuning.js).");
    return L.netLengths(doc,defs,options);
  }

  // ---------------------------------------------------------------- scope coverage
  // Rule scopes that match no object on the board: such a rule silently checks nothing.
  // Objects tried: copper, tracks, vias, holes, pads and overlay features, every net, every
  // component and every polygon. Returns [{id, name, type, which:"scope"|"scope2", query, enabled}].
  function scopeObjects(doc,defs,set,geo,legend=noLegend()){
    const extra=[];
    for(const net of boardNets(doc,set))extra.push(netSubject(net));
    for(const i of doc.items){
      if(i.kind==="part"&&i.ref)extra.push({id:i.id,item:i,component:i.ref,kind:"part",layer:i.layer==="Bottom"?"Bottom":"Top",span:sideSpan(i.layer==="Bottom"?"Bottom":"Top"),at:[i.x,i.y],box:[i.x,i.y,i.x,i.y]});
      else if(i.kind==="polygon"&&Array.isArray(i.points)&&i.points.length>2){const b=A.bounds(i.points);extra.push({kind:"polygon",net:i.net||"",layer:i.layer||null,span:sideSpan(i.layer),polygon:i.name||"",id:i.id,at:i.points[0],box:b});}
    }
    return [geo.copper,geo.tracks,geo.vias,geo.holes,geo.pads,geo.silk,legend.features,extra];
  }
  /** @param {(rule: any) => boolean} [keep] the rules to look at (default all) */
  function emptyScopes(doc,defs,R,geo,keep=()=>true,legend=noLegend()){
    const lists=scopeObjects(doc,defs,R.set,geo,legend),seen=new Map(),out=[];
    const matches=s=>{
      const k=JSON.stringify(s);if(seen.has(k))return seen.get(k);
      const m=R.matcher(s);let hit=false;
      outer:for(const L of lists)for(const o of L)if(m(o)){hit=true;break outer;}
      seen.set(k,hit);return hit;
    };
    for(const r of R.set.list){
      if(!keep(r))continue;
      for(const which of ["scope","scope2"]){const s=r[which];if(allScope(s)||R.diagnostics.some(d=>d.ruleId===r.id&&d.side===which))continue;
        if(!matches(s))out.push({id:r.id,name:r.name,type:r.type,which,query:scopeQuery(s),enabled:r.enabled});}
    }
    return out;
  }
  function scopeCoverage(board,defs,options={}){
    if(board?.kind!=="pcb")return [];
    const R=compile(migrate(options.rules??stored(board,options.project)),{doc:board,project:options.project,explicit:options.rules!=null});
    defs??=new Map();
    const geo=options.geo||extract(board,defs,{project:options.project});
    const outlineInk=R.byType.boardOutlineClearance.some(r=>r.includeOverlay);
    const legend=outlineInk||R.byType.silkToMask.length?legendInk(board,defs,options.project,geo.objects,!outlineInk):noLegend();
    return emptyScopes(board,defs,R,geo,undefined,legend);
  }
  const coverageNote=e=>TYPES[e.type].title+" rule "+e.name+": the "+(e.which==="scope2"?"second":"first")+" scope "+e.query+" matches no objects on this board, so the rule checks nothing.";

  // These settings select checks only. The same enabled rules still govern routing and pours.
  function checkMode(options={}){return options.checkMode ?? (options.types!=null ? "all" : "batch");}
  // Checks that run only when asked for, by type (options.types: MCP, tests) or by the user's
  // preference (Preferences › Design Checks). Altium has no missing-courtyard check and many imported
  // footprints have no courtyard, so Missing Courtyard is off by default. A board's exclusions still apply.
  const OPT_IN=Object.freeze({courtyard:"checks.courtyard"});
  function optedIn(type,options){
    const key=OPT_IN[type];
    if(!key||options.types?.includes(type))return true;
    try{return globalThis.WafflePref?.get?.(key,false)===true;}catch{return false;}
  }
  function checkSelected(doc,type,options={}){
    const mode=checkMode(options);
    return (!options.types||options.types.includes(type))&&optedIn(type,options)&&!doc?.ruleCheckSelection?.[mode]?.includes(type);
  }

  // ---------------------------------------------------------------- design rule check
  // The Short-Circuit findings of a connectivity result's shorts, for the rules R holds: flag(rule,
  // finding) takes each. A short is one pair of nets in contact, or the nets an object of no net joins
  // (bridge): marked where its two objects meet when they touch (at), else at each object. Its nets
  // (subject.nets) are part of its key; island, the ids its island's one short had in earlier versions.
  function shortFlags(R,conn,flag){
    for(const s of conn.shorts){
      let rule=null;
      for(const r of R.byType.short){if(s.nets.some(a=>s.nets.some(b=>a!==b&&r.m1(netSubject(a))&&r.m2(netSubject(b))))){rule=r;break;}}
      if(rule&&!rule.allowed)flag(rule,{id:s.fromId,otherId:s.toId,title:s.bridge?s.fromLabel+" (no net)":s.fromLabel+" ↔ "+s.toLabel,
        detail:"Short circuit between nets "+s.nets.join(", ")+(s.bridge?" through copper of no net":""),at:s.at||s.from,otherAt:s.at||s.to,
        subject:{nets:s.nets,...(s.island?{island:s.island}:null),...(s.bridge?{bridge:true}:null)}});
    }
  }
  // An Un-Routed Net finding for each airwire of a net in netSet (every net without one), under the first
  // rule for the net. Its points are copies: a result read from the editor's connectivity is not held.
  function unroutedFlags(R,conn,flag,netSet=null){
    for(const a of conn.airwires){
      if(netSet&&!netSet.has(a.net))continue;
      const r=R.first("unrouted",netSubject(a.net));
      if(r)flag(r,{id:a.fromId,otherId:a.toId,net:a.net,title:"Net "+a.net+" between "+a.fromLabel+" and "+a.toLabel,detail:"Un-routed connection",actual:a.distance,at:a.from?.slice(),otherAt:a.to?.slice()});
    }
  }
  // WaffleRules.shortFindings and unroutedFindings(board, defs, rules?, connections, {project, compiled, limit}):
  // the Short-Circuit and Un-Routed Net findings drc() makes from a connectivity result (WaffleConnectivity.inspect),
  // without reading the board's geometry: online DRC takes the whole board's from the editor's connectivity.
  // They read the result only.
  function connectionFindings(flags,doc,defs,rules,conn,options){
    const compiled=options.compiled??compiledRules(doc,{rules:rules??undefined,defs,project:options.project}),set=compiled.set;
    const cap=options.limit??2000,tallies=new Map(),out=[];
    flags(compiled,conn,(r,v)=>{
      let t=tallies.get(r.id);if(!t)tallies.set(r.id,t={count:0});
      if(++t.count<=cap)out.push({type:r.type,ruleId:r.id,ruleName:r.name,source:r.label||r.name,...(set.ruleSets?{ruleSet:ruleSetOf(r)}:null),...v});
    });
    return out;
  }
  const shortFindings=(doc,defs,rules,conn,options={})=>connectionFindings(shortFlags,doc,defs,rules,conn,options);
  const unroutedFindings=(doc,defs,rules,conn,options={})=>connectionFindings(unroutedFlags,doc,defs,rules,conn,options);
  // Which net(s) a board's items and DRC violations belong to: shared by net-scoped DRC and incremental cache updates.
  function updateNetIndex(idx,objects){if(idx&&objects?.size)for(const [id,o] of objects)idx.file(id,o.now?o.live:null);return idx;}
  function itemNetIndex(doc){
    const byId=new Map(),partPinNet=new Map(),itemsByNet=new Map(),unassigned=new Set(),parts=new Set(),meta=new Map(),rank=new Map(),netsOf=globalThis.WaffleEditSummary?.netsOf;
    let nextRank=0;
    const touch=(n,i,add)=>{if(add)(itemsByNet.get(n)||itemsByNet.set(n,new Set()).get(n)).add(i);else{const s=itemsByNet.get(n);if(s){s.delete(i);if(!s.size)itemsByNet.delete(n);}}};
    const file=(id,item)=>{
      const old=meta.get(id),r=old?old.rank:nextRank++;
      if(old){
        byId.delete(id);rank.delete(id);meta.delete(id);
        if(old.part){parts.delete(old.item);for(const [p,n] of old.pins){if(partPinNet.get(old.ref+"."+p)===n)partPinNet.delete(old.ref+"."+p);touch(n,old.item,0);}}
        else if(old.net)touch(old.net,old.item,0);else unassigned.delete(old.item);
      }
      if(!item)return;
      rank.set(id,r);
      if(item.kind==="part"){
        byId.set(id,null);parts.add(item);
        const ref=item.ref||id,pins=[];
        for(const [p,n] of Object.entries(item.pinNets||{}))if(n){pins.push([p,n]);partPinNet.set(ref+"."+p,n);touch(n,item,1);}
        meta.set(id,{item,part:1,ref,pins,rank:r});
      }else{
        const net=netsOf?netsOf(item)[0]:item.net;
        if(net){byId.set(id,net);touch(net,item,1);}else unassigned.add(item);
        meta.set(id,{item,part:0,net:net||"",rank:r});
      }
    };
    for(const i of doc?.items||[])if(i?.id)file(i.id,i);
    const idx={byId,partPinNet,itemsByNet,unassigned,parts,rank,file,update:o=>updateNetIndex(idx,o)};
    return idx;
  }
  // A polygon's possible thermal targets by its net (polygon-pour.js connectTarget takes a same-net pad or
  // via only): the vias, pads and parts on the net, a part by its pin nets or by the own net of a footprint
  // pad it names no net for, in board order. index: itemNetIndex(doc).
  function thermalTargets(doc,defs,index){
    const byNet=new Map();let padNets=null;
    return net=>{
      let list=byNet.get(net);if(list)return list;
      if(!padNets){
        padNets=new Map();
        for(const part of index.parts)for(const p of A.placedFootprint(defs,part,doc)?.pads||[])
          if(p.net&&!(part.pinNets&&own(part.pinNets,p.number)))(padNets.get(p.net)||padNets.set(p.net,new Set()).get(p.net)).add(part);
      }
      const set=new Set(index.itemsByNet.get(net));for(const part of padNets.get(net)||[])set.add(part);
      list=[...set].filter(i=>i.kind==="via"||i.kind==="pad"||i.kind==="part").sort((a,b)=>index.rank.get(a.id)-index.rank.get(b.id));
      byNet.set(net,list);return list;
    };
  }
  function violationNets(v,index,compiled,xsignals){
    if(!v)return [];
    if(v.net&&!v.xSignal&&!v.otherId&&!v.subject?.nets&&v.what!=="Intra-pair skew"&&v.what!=="Phase skew"){
      const idNet=v.id&&index?.byId?.get?.(v.id);
      if(!idNet||idNet===v.net)return [v.net];
    }
    const out=[],add=n=>{if(n&&!out.includes(n))out.push(n);};
    add(v.net);
    if(Array.isArray(v.subject?.nets))for(const n of v.subject.nets)add(n);
    if(v.xSignal){
      const xs=typeof xsignals==="function"?xsignals():xsignals;
      const x=xs?.find?.(s=>s.name===v.xSignal);
      if(x?.nets)for(const n of x.nets)add(n);
      const xm=/\((.+?)\)$/.exec(v.title||"");
      if(xm)for(const part of xm[1].split(" → "))add(part.trim());
    }
    if(v.what==="Intra-pair skew"||v.what==="Phase skew"){
      const pm=/^Differential pair (.+?) \(/.exec(v.title||"");
      const p=pm&&compiled?.pairs?.get?.(pm[1]);
      if(p){add(p.positive);add(p.negative);}
    }
    const nm=/^Net (.+?)(?: between | against | relative to | \(\d+ vias\)| missing | has |$)/.exec(v.title||"");
    if(nm)add(nm[1]);
    if(v.type==="smtToPlane"){
      add(index?.byId?.get?.(v.otherId));
      const padm=/^([^.\s]+\.[^.\s→]+)/.exec(v.title||"");
      if(padm)add(index?.partPinNet?.get?.(padm[1]));
    }
    add(index?.byId?.get?.(v.id));
    add(index?.byId?.get?.(v.otherId));
    return out;
  }
  function expandNetClosure(doc,defs,compiled,rawNets,options={}){
    const expanded=new Set();
    for(const n of rawNets||[])if(n)expanded.add(n);
    const wrap=evalNets=>options.withRefs?{checkedNets:expanded,evalNets}:expanded;
    const R=compiled,hasML=R.byType.matchedLengths.length>0,hasMD=R.byType.matchedDelays.length>0,hasRD=R.byType.relativeDelay.length>0;
    const hasXs=[...NET_TIMING_RULES].some(t=>R.byType[t].some(XS_SCOPE));
    if(!expanded.size||(!hasML&&!hasMD&&!hasRD&&!R.pairs.size&&!hasXs))return wrap(expanded);
    const X=globalThis.WaffleXSignals,L=globalThis.WaffleLength,xsView=globalThis.WaffleSignals?.xsView?.(doc,options.project),mayHaveXs=!xsView||xsView.xSignals.length>0;
    let namesList=options.boardNames?[...options.boardNames]:null,routingIndex,xsList,xsGroups;
    const getNames=()=>namesList??=boardNets(doc,R.set,options.netIndex?.itemsByNet?.keys());
    const getParts=()=>options.netIndex?.parts?(routingIndex??={parts:new Map([...options.netIndex.parts].filter(p=>p.ref).map(p=>[p.ref,p]))}).parts:(routingIndex??=L?.routingIndex?.(doc,defs,{project:options.project}))?.parts;
    const getXs=()=>xsList??=(mayHaveXs&&X?.list?.(doc,getParts(),options.project)||[]);
    const getXsGroups=()=>xsGroups??=(mayHaveXs&&X?.ruleGroups?.(doc,R,getParts(),options.project)||[]);
    const groupNets=["matchedLengths","matchedDelays"].flatMap(type=>R.byType[type].some(r=>!XS_SCOPE(r))?matchedGroups(doc,{compiled:R,type,boardNames:getNames()}):[]);
    const matchSide=(isXs,m,xsAll,set)=>{
      const all=[];let hit=false;
      if(isXs){for(const x of xsAll)if(m({kind:"signal",name:x.name,net:x.nets?.[0]||"",xSignal:x.name})){all.push(...(x.nets||[]));hit||=(x.nets||[]).some(n=>set.has(n));}}
      else for(const n of getNames())if(m({kind:"net",name:n,net:n,pair:R.pairOfNet?.get?.(n)?.name})){all.push(n);hit||=set.has(n);}
      return {hit,all};
    };
    const relMeta=hasRD?R.byType.relativeDelay.map(r=>{const xs1=hasXsDep(r.scopePlan),xs2=hasXsDep(r.scope2Plan);return {r,side1Xs:xs1||(xs2&&allScope(r.scope)),side2Xs:xs2||(xs1&&allScope(r.scope2))};}):[];
    const xsAll=relMeta.some(m=>m.side1Xs||m.side2Xs)?getXs():null;
    let changed=true;
    for(let pass=0;pass<4&&changed;pass++){
      changed=false;
      const add=n=>{if(n&&!expanded.has(n)){expanded.add(n);changed=true;}};
      for(const p of R.pairs.values())if(expanded.has(p.positive)||expanded.has(p.negative)){add(p.positive);add(p.negative);}
      for(const g of groupNets)if(g.nets.some(n=>expanded.has(n)))for(const n of g.nets)add(n);
      for(const {r,side1Xs,side2Xs} of relMeta){
        const s2=matchSide(side2Xs,r.m2,xsAll,expanded),s1=options.refs?matchSide(side1Xs,r.m1,xsAll,expanded):null;
        if(s2.hit){for(const n of (s1??matchSide(side1Xs,r.m1,xsAll,expanded)).all)add(n);for(const n of s2.all)add(n);}
        else if(options.refs&&s1?.hit)for(const n of s2.all)add(n);
      }
      if(mayHaveXs&&(hasXs||hasML)){
        for(const x of getXs())if((x.nets||[]).some(n=>expanded.has(n)))for(const n of x.nets||[])add(n);
        for(const g of getXsGroups())if(g.members?.some(m=>(m.xs?.nets||m.nets||[]).some(n=>expanded.has(n))))
          for(const m of g.members)for(const n of (m.xs?.nets||m.nets||[]))add(n);
      }
    }
    if(!options.withRefs)return expanded;
    const refNets=new Set(expanded);
    for(const {r,side1Xs,side2Xs} of relMeta)if(matchSide(side1Xs,r.m1,xsAll,expanded).hit)for(const n of matchSide(side2Xs,r.m2,xsAll,expanded).all)if(n)refNets.add(n);
    return {checkedNets:expanded,evalNets:refNets.size>expanded.size?refNets:expanded};
  }
  // With keepUnassigned (Un-Routed Net) a kept part keeps all its pins: trimming them to the set's nets
  // would turn the other nets' pads into unassigned copper, which Un-Routed Net reads.
  function netSubDocument(doc,defs,netSet,{keepUnassigned=false,netIndex=null}={}){
    const readDef=globalThis.WafflePCBAppearance?.readDefinition,seen=netIndex?.itemsByNet?new Set():null,items=[];
    const filterPart=i=>{
      const kept={},pn=i.pinNets;let hit=false;
      if(pn)for(const [k,v] of Object.entries(pn))if(v&&netSet.has(v)){kept[k]=v;hit=true;}
      if(!hit){
        const def=readDef?.(defs,i.def,doc,i)??defs?.get?.(i.def),pads=(A.resolveFootprint?A.resolveFootprint(def,i):def?.footprint)?.pads||[];
        hit=pads.some(p=>p.net&&netSet.has(p.net))||(keepUnassigned&&pads.some(p=>!p.net&&!(pn&&pn[p.number])));
      }
      return hit?(pn&&!keepUnassigned?{...i,pinNets:kept}:i):null;
    };
    const push=i=>{if(!i||seen?.has(i))return;seen?.add(i);const out=i.kind==="part"?filterPart(i):i;if(out)items.push(out);};
    if(seen){
      for(const net of netSet)for(const i of netIndex.itemsByNet.get(net)||[])push(i);
      if(keepUnassigned){for(const i of netIndex.unassigned||[])push(i);for(const i of netIndex.parts||[])push(i);}
      else if(defs?.size)for(const d of defs.values())if(d?.footprint?.pads?.some(p=>p.net&&netSet.has(p.net))){for(const i of netIndex.parts||[])push(i);break;}
      if(netIndex.rank&&items.length>1)items.sort((a,b)=>(netIndex.rank.get(a.id)??Infinity)-(netIndex.rank.get(b.id)??Infinity));
    }else for(const i of doc?.items||[])if(i&&(i.kind==="part"||(i.net&&netSet.has(i.net))||(keepUnassigned&&!i.net)))push(i);
    return {...doc,items};
  }
  // WaffleRules.drc(board, defs, rules?, {types, limit, connections, legacyLabels})
  // types: rule types to run (default all). limit: violations kept per rule.
  // connections: a WaffleConnectivity.inspect result, or a function returning one.
  function drc(doc,defs,rules,options={}){
    if(doc?.kind!=="pcb")throw Error("Open a PCB layout to check board rules.");
    const scopeDoc=options.scopeDoc??doc,source=options.compiled?null:stored(scopeDoc,options.project);
    validate(rules??=options.compiled?.set??source??defaults(),{allowFuture:true,allowUnknown:true});
    const started=now(),set=options.compiled?.set??migrate(rules,options.legacyLabels),
      compiled=options.compiled??compile(set,{doc:scopeDoc,defs,project:options.project,explicit:rules!==source,...(options.store&&{store:options.store})});
    let R=compiled;
    const rawNetFilter=options.netFilter?new Set([...options.netFilter].filter(Boolean)):null;
    // check() is never asked withRefs, so the closure is the set itself.
    const netSet=/** @type {Set<string>} */ (rawNetFilter?(options.expandNets===false?rawNetFilter:expandNetClosure(scopeDoc,defs,compiled,rawNetFilter,options)):null);
    const NET_SKIP=new Set(["silkToSilk","silkToMask","componentHeight","componentClearance","dfaSpacing","modifiedPolygon","solderMaskSliver","fabricationTestpoint","assemblyTestpoint"]);
    const baseTypes=options.types??(netSet?ORDER.filter(t=>!NET_SKIP.has(t)):ORDER);
    const mode=checkMode(options),excluded=scopeDoc.ruleCheckSelection?.[mode],
      only=options.types||excluded||netSet?new Set(baseTypes.filter(t=>!excluded?.includes(t))):null;
    const active=t=>(!only||only.has(t))&&R.byType[t].length>0;
    const cap=options.limit??2000,tallies=new Map(),violations=[],notes=[],stats={candidates:0};
    if(excluded?.length&&mode==="batch")notes.push("Using the board's batch check selection (Design › Rules › Check Selection).");
    let netIdx=options.netIndex??null,xsAll=null;
    const getXsAll=()=>xsAll??=globalThis.WaffleXSignals?.list?.(scopeDoc,undefined,options.project)||[];
    const hasFilterHit=v=>!netSet||violationNets(v,v.net&&!v.xSignal&&!v.otherId&&!v.subject?.nets?null:(netIdx??=itemNetIndex(scopeDoc)),R,v.xSignal?getXsAll:null).some(n=>netSet.has(n));
    function flag(r,v){
      if(netSet&&!hasFilterHit(v))return;
      let t=tallies.get(r.id);if(!t)tallies.set(r.id,t={count:0});
      if(++t.count<=cap)violations.push({type:r.type,ruleId:r.id,ruleName:r.name,source:r.label||r.name,...(set.ruleSets?{ruleSet:ruleSetOf(r)}:null),...v});
    }
    R.measurementIssues.clear();
    let netDoc=null;
    const getNetDoc=()=>netDoc??=netSubDocument(doc,defs,netSet,{keepUnassigned:active("unrouted"),netIndex:options.netIndex});
    const pureNetWide=!!netSet&&ORDER.every(t=>!active(t)||NET_SCOPED_SET.has(t));
    const extractDoc=pureNetWide&&!options.geo?getNetDoc():doc;
    // Scope coverage (emptyScopes) reads every extracted list, overlay included: it runs on full runs.
    const coverage=!(options.scopes===false||(options.types||netSet)&&options.scopes!==true);
    const silk=coverage||ORDER.some(t=>active(t)&&readsFeature(t,"silk"));
    const geo=options.geo??extract(extractDoc,defs,{project:options.project,...((options.padSlots||active("sameNetClearance"))&&{padSlots:true}),...(!silk&&{silk:false})});
    // hs-xsignals: Length, Propagation Delay and Matched Lengths/Delays rules scoped to xSignals
    // (InxSignal / InxSignalClass) are checked per xSignal by xsignals.js, not per net.
    // Relative Delay evaluates net- and xSignal-scoped rules together in timing-vision.js so priority claiming holds across both.
    const xsBy={};
    for(const t of NET_TIMING_RULES)if(t!=="relativeDelay")xsBy[t]=compiled.byType[t].filter(XS_SCOPE);
    if(Object.values(xsBy).some(l=>l.length)){
      const byType={...compiled.byType};
      for(const t of Object.keys(xsBy))byType[t]=byType[t].filter(r=>!XS_SCOPE(r));
      R={...compiled,byType,first:(type,o)=>xsBy[type]?.length?byType[type].find(r=>r.m1(o))??null:compiled.first(type,o)};
    }
    const ties=globalThis.WaffleNetTies?.drcTies(doc,defs)||null;
    const outlineInk=active("boardOutlineClearance")&&R.byType.boardOutlineClearance.some(r=>r.includeOverlay);
    const legend=outlineInk||active("silkToMask") ? legendInk(doc,defs,options.project,geo.objects,!outlineInk) : noLegend();
    // Scopes that match nothing (full runs only: online DRC checks a part of the board).
    const empty=!coverage?[]:emptyScopes(doc,defs,R,geo,r=>ruleActive(set,r)&&CHECKED.has(r.type)&&!RIGID_FLEX.has(r.type),legend);
    for(const e of empty)notes.push(coverageNote(e));
    const best=(map,key,v)=>{const p=map.get(key);if(!p||v.actual<p.actual)map.set(key,v);};
    const pairKey=(a,b)=>Math.min(a,b)*67108864+Math.max(a,b);
    const pairedClearance=active("clearance")&&needsClearancePairs(R.byType.clearance);
    if(active("clearance")){
      const CR=R.byType.clearance;
      if(pairedClearance){
        const F=geo.copper,found=new Map(),reach=Math.max(...CR.map(clearanceMax));
        stats.candidates+=pairs(F,reach,(a,b)=>{
          if(a.net===b.net||(netSet&&!netSet.has(a.net)&&!netSet.has(b.net))||a.span[1]<b.span[0]||b.span[1]<a.span[0]||ties&&ties.skip(a,b))return;
          const r=R.clearanceRule(a,b);if(!r)return;
          const need=clearanceGap(r,a.ck,b.ck);
          if(a.box[0]-b.box[2]>=need||b.box[0]-a.box[2]>=need||a.box[1]-b.box[3]>=need||b.box[1]-a.box[3]>=need)return;
          const g=pieceGap(a,b,need);if(g.d+EPS>=need)return;
          best(found,pairKey(a.obj,b.obj),{r,id:a.id,otherId:b.id,title:a.label+" ↔ "+b.label,actual:g.d,required:need,limit:"min",at:g.at,otherAt:g.at,...(r.objects?{kinds:[a.ck,b.ck]}:null)});
        });
        // Hole cells of the matrix: drilled holes against copper of other nets (the hole's
        // own pad or via is skipped). Only rules that set a hole cell check holes.
        if(geo.holes.length&&CR.some(r=>r.objects&&Object.keys(r.objects).some(k=>k.endsWith("-hole")))){
          const H=F.concat(geo.holes),hreach=Math.max(0,...CR.map(r=>Math.max(0,...Object.keys(r.objects||{}).filter(k=>k.endsWith("-hole")).map(k=>r.objects[k]))));
          stats.candidates+=pairs(H,hreach,(c,h)=>{
            if(h.obj===c.obj||h.net===c.net||h.span[1]<c.span[0]||c.span[1]<h.span[0]||ties&&h.net&&ties.skip(h,c))return;
            const r=R.clearanceRule(h,c),need=clearanceLimit(r,h.ck,c.ck);if(need==null)return;
            const g=pieceGap(h,c,need);if(g.d+EPS>=need)return;
            best(found,pairKey(h.obj,c.obj)+.5,{r,id:h.id,otherId:c.id,title:"Hole of "+h.label+" ↔ "+c.label,what:"Hole clearance",actual:g.d,required:need,limit:"min",at:g.at,otherAt:c.at||g.at,kinds:["hole",c.ck]});
          },F.length);
        }
        for(const {r,...v} of found.values())flag(r,v);
      }
      if(CR.some(r=>r.objects&&Object.keys(r.objects).some(k=>/(^|-)poly(-|$)/.test(k))))notes.push("Clearance matrix cells for polygons are kept for Altium round trips; polygon pours use their own clearance.");
      // Keep-outs (pcb-draw.js): copper touching a keep-out on a shared layer.
      if(globalThis.WafflePCBDraw?.keepoutViolations)for(const v of WafflePCBDraw.keepoutViolations(doc,defs,{limit:Infinity}))flag(R.byType.clearance[0],{...v,limit:"min"});
      // Teardrops left behind by an edit to their track, pad or via.
      if(!options.legacyLabels)for(const t of staleTeardrops(doc,defs)){
        const r=R.clearanceRule({net:t.net,layer:t.layer,span:sideSpan(t.layer)},{net:"",layer:t.layer,span:sideSpan(t.layer)})||R.byType.clearance[0];
        flag(r,{id:t.id,title:"Stale teardrop ("+layerLabel(t.layer)+")"+(t.net?" "+t.net:""),what:"Stale teardrop",detail:"Stale teardrop: "+t.reason+". Add teardrops again (Tools → Teardrops) or delete it.",at:t.at,stale:true});
      }
    }
    const IMP=globalThis.WaffleImpedance;
    const zText=(p,v)=>{const z=IMP?.solve?.({...p.geom,...v});return z?.ok?" · Z "+(v.s!=null?z.zdiff:z.z).toFixed(1)+" Ω (profile "+p.target+" Ω ±"+p.tolerance+" %)":"";};
    if(active("width"))for(const t of geo.tracks){
      if(netSet&&!netSet.has(t.net))continue;
      const r=R.first("width",t);if(!r||!Number.isFinite(t.width))continue;
      // Rigid-flex: each substack the track runs through has its own profile values.
      const parts=r.impedanceProfile&&globalThis.WaffleRigidFlex?.stacksAlong?.(doc,t.points)||[{stack:null}];
      let profiled=false;
      for(const part of parts){
        const p=profileAt(r,t.item.layer||"Top",doc,R.profiles,part.stack);
        if(!p)continue;profiled=true;
        const low=t.width+EPS<p.minWidth,high=t.width-EPS>p.maxWidth;
        if(low||high){flag(r,{id:t.id,title:t.label+(parts.length>1||part.stack&&part.stack!=="main"?" in "+part.regionName:"")+zText(p,{w:t.width}),what:"Impedance width",actual:t.width,required:low?p.minWidth:p.maxWidth,limit:low?"min":"max",at:part.at||t.at,profile:r.impedanceProfile});break;}
      }
      if(profiled)continue;
      const {min,max}=widthAt(r,t.layer);
      if(min!=null&&t.width+EPS<min)flag(r,{id:t.id,title:t.label,actual:t.width,required:min,limit:"min",at:t.at});
      else if(max!=null&&t.width-EPS>max)flag(r,{id:t.id,title:t.label,actual:t.width,required:max,limit:"max",at:t.at});
    }
    if(active("routingLayers"))for(const t of geo.tracks){
      if(netSet&&!netSet.has(t.net))continue;
      const r=R.first("routingLayers",t);
      if(r&&r.excluded.includes(t.item.layer||"Top"))flag(r,{id:t.id,title:t.label,detail:"Layer "+layerLabel(t.item.layer||"Top")+" is not allowed for routing",at:t.at});
    }
    if(active("viaStyle"))for(const v of geo.vias){
      if(netSet&&!netSet.has(v.net))continue;
      const {land,hole}=R.viaStyle(v),i=v.item;
      const test=(r,actual,min,max,what,field)=>{
        if(!r||!Number.isFinite(actual))return;
        if(min!=null&&actual+EPS<min)flag(r,{id:v.id,title:v.label,what,field,actual,required:min,limit:"min",at:v.at});
        else if(max!=null&&actual-EPS>max)flag(r,{id:v.id,title:v.label,what,field,actual,required:max,limit:"max",at:v.at});
      };
      test(hole,i.drill,hole?.holeMin,hole?.holeMax,"Via hole","hole");
      test(land,i.diameter,land?.diameterMin,land?.diameterMax,"Via diameter","diameter");
    }
    if(active("holeSize"))for(const h of geo.holes){
      const r=R.first("holeSize",h);if(!r)continue;const d=h.radius*2;
      if(r.min!=null&&d+EPS<r.min)flag(r,{id:h.id,title:h.label,what:"Hole",actual:d,required:r.min,limit:"min",at:h.at});
      else if(r.max!=null&&d-EPS>r.max)flag(r,{id:h.id,title:h.label,what:"Hole",actual:d,required:r.max,limit:"max",at:h.at});
    }
    if(active("annularRing"))for(const h of geo.holes){
      if(h.ring==null)continue;const r=R.first("annularRing",h);
      if(r&&h.ring+EPS<r.min){
        const actual=Math.max(0,h.ring),subject={ring:actual};
        if(h.padIndex!=null)Object.assign(subject,{padIndex:h.padIndex},A.footprintPadKeys(h.parent.def,h.item,h.padIndex,h.padCount));
        flag(r,{id:h.id,title:h.label,what:"Annular ring",actual,required:r.min,limit:"min",at:h.at,subject});
      }
    }
    if(active("holeToHole")){
      const reach=Math.max(...R.byType.holeToHole.map(r=>r.gap)),found=new Map(),stack=globalThis.WaffleViaStack;
      let keys;const micro=h=>h.kind==="via"&&(stack?stack.isMicrovia(h.item,keys??=stack.keysOf(doc,null,defs)):h.item.microvia===true);
      stats.candidates+=pairs(geo.holes,reach,(a,b)=>{
        if(a.span[1]<b.span[0]||b.span[1]<a.span[0])return;
        const r=R.either("holeToHole",a,b);if(!r)return;
        const touches=a.span[1]===b.span[0]||b.span[1]===a.span[0];
        if(touches&&dist(a.at,b.at)<=EPS){
          if(r.allowStackedMicrovias===false&&micro(a)&&micro(b))
            flag(r,{id:a.id,otherId:b.id,title:a.label+" ↔ "+b.label,detail:"Stacked microvias are disallowed",at:a.at});
          return;
        }
        const {d,at}=gap(a,b);if(d+EPS>=r.gap)return;
        best(found,pairKey(a.obj,b.obj),{r,id:a.id,otherId:b.id,title:a.what+" hole "+a.label+" ↔ "+b.what+" hole "+b.label,actual:d,required:r.gap,limit:"min",at,otherAt:b.at});
      });
      for(const {r,...v} of found.values())flag(r,v);
    }
    if(active("fabricationTestpoint")){
      for(const o of geo.testpoints){
        const i=o.item;
        for(const side of ["Top","Bottom"]){
          if(i.fabTestpoint!==side&&i.fabTestpoint!=="Both")continue;
          const idx=copperIndex(side),r=R.first("fabricationTestpoint",{...o,layer:side,span:[idx,idx]});if(!r)continue;
          const location={id:o.id,title:o.label+" · "+side+" fabrication testpoint",at:o.at};
          if(!r[side==="Top"?"allowTop":"allowBottom"])flag(r,{...location,detail:"Fabrication testpoint side is disallowed"});
          const land=i.kind==="via"?globalThis.WaffleViaStack?.padOn(i,side)??{diameter:i.diameter,shape:i.shape||"round"}:null;
          const size=land?(land.shape==="round"?land.diameter:null):i.shape==="round"&&Math.abs(i.w-i.h)<EPS?i.w:null;
          for(const [what,actual,min,max] of [["Land diameter",size,r.minSize,r.maxSize],["Drill",i.drill||0,r.minHole,r.maxHole]]){
            if(!Number.isFinite(actual))continue;
            if(actual+EPS<min)flag(r,{...location,what,actual,required:min,limit:"min"});
            else if(max!=null&&actual-EPS>max)flag(r,{...location,what,actual,required:max,limit:"max"});
          }
        }
      }
    }
    if(active("componentHeight")){
      let unknown=0;
      for(const part of doc.items)if(part.kind==="part"){
        const at=[part.x,part.y],o={id:part.id,item:part,kind:"part",component:part.ref,at,layer:part.layer||"Top",box:[...at,...at]};
        const r=R.first("componentHeight",o);if(!r)continue;
        const bodies=part.bodies3d,height=bodies?.length?bodies.every(b=>Number.isFinite(b.maxZ))?Math.max(...bodies.map(b=>b.maxZ)):null:part.height??Waffle.placedFootprint(defs,part,doc)?.height;
        if(!Number.isFinite(height)){unknown++;continue;}
        if(height+EPS<r.min||r.max!=null&&height-EPS>r.max){const low=height+EPS<r.min;flag(r,{id:part.id,title:part.ref||"Component",what:"Component height",at,actual:height,required:low?r.min:r.max,limit:low?"min":"max"});}
      }
      if(unknown)notes.push(unknown+" components have no authored height for the Height rule.");
    }
    let copperReport;
    if(active("modifiedPolygon")&&doc.items.some(i=>i.kind==="polygon"&&!i.cutout)){
      const P=globalThis.WafflePolygonPour;
      if(!P)notes.push("Modified Polygon checks need the polygon pour module.");
      else{
        copperReport=P.inspectCopper(scopeDoc,defs,{project:options.project});
        if(copperReport.state==="pending"||copperReport.state==="unknown")
          notes.push("Modified Polygon checks are waiting for copper verification.");
        const changed=new Set(copperReport.stale);
        for(const i of doc.items)if(i.kind==="polygon"&&!i.cutout&&i.points?.length){
          const r=R.first("modifiedPolygon",{id:i.id,item:i,kind:"polygon",polygon:i.name||"",net:i.net||"",layer:i.layer,at:i.points[0],box:A.bounds(i.points)});
          if(r&&(i.shelved?!r.allowShelved:changed.has(i.id)&&!r.allowModified))flag(r,{id:i.id,title:i.name||"Polygon",detail:i.shelved?"Polygon is shelved":"Polygon needs to be repoured",at:i.points[0]});
        }
      }
    }
    if(active("boardOutlineClearance"))edgeCheck(doc,geo,outlineInk?legend:null,R,flag,notes,stats);
    if(active("silkToMask")&&geo.silk.length&&geo.pads.length){
      const openings=[];
      for(const p of geo.pads){
        const sides=[p.span[0]===0?0:null,p.span[1]===127?127:null].filter(x=>x!=null);
        for(const side of sides){
          const layer=side===0?"Top":"Bottom",mask=R.first("solderMask",{...p,layer,span:[side,side]}),top=side===0;
          const tent=p.item.tent?.[top?"top":"bottom"]??(Number.isFinite(p.item.maskExpansion)?false:mask?.[top?"tentTop":"tentBottom"]);
          const expansion=p.item.maskExpansion??mask?.expansion??DEFAULT_SOLDER;
          if(tent)continue;
          // Placed as the land itself and the fabricated mask are (WaffleMaskOpenings): a mirrored part's pad is mirrored.
          const placed=p.maskOnly?null:WaffleResolvedLand.place(p.item,p.parent);
          const shape=p.maskOnly?(expansion>0?{core:[p.at],radius:expansion}:null):padCore(p.item,placed.at,placed.angle,expansion,placed.mirror);
          if(!shape)continue;
          const aperture=openingFeature(p,shape,!p.maskOnly&&WaffleResolvedLand.shape(p.item.shape,p.item.w,p.item.h)==="custom");
          if(!aperture)continue;
          const box=p.box.map((v,k)=>k<2?Math.min(v,aperture.box[k]):Math.max(v,aperture.box[k]));
          openings.push({...aperture,box,land:p,expansion,exposed:p.maskOnly?null:expansion<0?aperture:p,side});
        }
      }
      const reach=Math.max(...R.byType.silkToMask.map(r=>r.gap))+Math.max(0,...openings.map(o=>o.expansion)),found=new Map();
      stats.candidates+=pairs(geo.silk.concat(openings),reach,(s,p)=>{
        if(p.side!==s.side)return;
        const r=R.either("silkToMask",p,s);if(!r)return;
        // Existing native rules keep their documented outline-offset measurement and marker.
        const legacy=r.exposedCopper==null,surface=legacy?p.land:r.exposedCopper?p.exposed:p;
        if(!surface||legacy&&p.land.maskOnly)return;
        const g=pieceGap(s,surface,r.gap+(legacy?p.expansion:0)),d=legacy?Math.max(0,g.d-p.expansion):g.d;if(d+EPS>=r.gap)return;
        best(found,pairKey(s.obj,p.obj),{r,id:s.id,otherId:p.id,title:s.label+" ↔ "+(r.exposedCopper?"exposed copper of ":"mask opening of ")+p.label,actual:d,required:r.gap,limit:"min",at:g.at,otherAt:p.at});
      },geo.silk.length);
      for(const {r,...v} of found.values())flag(r,v);
    }
    if(active("silkToMask")){
      if(!outlineInk&&legend.unavailable)notes.push(legend.unavailable+" overlay text objects had missing or substituted glyph geometry.");
      // The earlier mask pass owns linework even when outline clearance needs all overlay ink.
      const text=outlineInk?legend.features.filter(f=>f.kind==="text"):legend.features;
      stats.candidates+=legendMaskCheck(doc,defs,R,text,flag,notes);
    }
    if(active("silkToSilk")&&geo.silk.length){
      const reach=Math.max(...R.byType.silkToSilk.map(r=>r.gap)),found=new Map(),owners=new Map();
      const owner=Uint32Array.from(geo.silk,f=>owners.get(f.group)??owners.set(f.group,owners.size).get(f.group));
      stats.candidates+=pairs(geo.silk,reach,(a,b)=>{
        if(a.side!==b.side||a.free&&b.free)return;
        const r=R.either("silkToSilk",a,b);if(!r)return;
        const g=pieceGap(a,b,r.gap);if(g.d+EPS>=r.gap)return;
        best(found,pairKey(a.obj,b.obj),{r,id:a.id,otherId:b.id,title:a.label+" ↔ "+b.label,actual:g.d,required:r.gap,limit:"min",at:g.at,otherAt:g.at});
      },null,owner);
      for(const {r,...v} of found.values())flag(r,v);
    }
    if(active("short")||active("unrouted")){
      let conn=null;
      const connDoc=netSet&&active("unrouted")&&!active("short")?getNetDoc():doc;
      // Without the un-routed check only shorts are read: no airwires (connectivity.js).
      try{conn=typeof options.connections==="function"?options.connections():options.connections||globalThis.WaffleConnectivity?.inspect(connDoc,defs,undefined,{airwires:active("unrouted"),project:options.project,...(scopeDoc!==connDoc?{scopeDoc}:null)})||null;}
      catch(e){notes.push("Connectivity was unavailable: "+e.message);}
      if(!conn)notes.push("Short-circuit and un-routed net checks need the board connectivity module.");
      else{
        if(active("short"))shortFlags(R,conn,flag);
        for(const t of conn.ties||[])notes.push("Net tie "+(t.ref||t.id)+" joins "+t.nets.join(" and ")+" (allowed short).");
        if(active("unrouted"))unroutedFlags(R,conn,flag,netSet);
      }
    }
    // Return path vias (via-fence.js): layer-changing signal vias need a reference via nearby.
    if(active("returnPathVia")){
      const F=globalThis.WaffleViaFence;
      if(!F)notes.push("Return path via checks need the via fencing module.");
      else{const fullDoc=options.scopeDoc||doc,nets=F.boardNets(fullDoc,defs);
        // A rule's references: the board's nets in its second scope (All: the ground nets).
        const refs=new Map(R.byType.returnPathVia.map(r=>[r,nets.filter(n=>allScope(r.scope2)?F.isGround(n):r.m2(netSubject(n)))]));
        const ruleOf=new Map(),governs=(r,via)=>{
          if(!ruleOf.has(via.id))ruleOf.set(via.id,R.directed("returnPathVia",copperSubject(via,null,"via",[via.x,via.y]),x=>refs.get(x).length>0));
          return ruleOf.get(via.id)===r;};
        for(const [r,referenceNets] of refs)if(referenceNets.length)
          for(const v of F.returnPathCheck(doc,defs,{signal:(_net,via)=>governs(r,via),referenceNets,distance:r.distance,boardNetsDoc:fullDoc}))flag(r,v);
      }
    }
    if(active("layerPairs")||active("hdiVias")){const VS=globalThis.WaffleViaStack;if(VS?.hdi)VS.hdi.drc(doc,defs,{first:(t,o)=>R.first(t,o),flag,notes,active});else notes.push("Layer pair and HDI via checks need the via stack module.");}/* hdi-drc */
    if(active("viaStub")){const VS=globalThis.WaffleViaStubs;if(VS)VS.drc(doc,defs,{first:(t,o)=>R.first(t,o),flag,notes,project:options.project});else notes.push("Via stub checks need the via stub module.");}
    if(active("zClearance")){const Z=globalThis.WaffleZClearance;if(Z)stats.candidates+=Z.drc(doc,defs,{geo,rules:R.byType.zClearance,first:(t,o)=>R.first(t,o),pairs,pieceGap,flag,notes,candidate:options.onRulePair})||0;else notes.push("Z-axis clearance checks need the Z-axis module (z-clearance.js).");}
    if(active("sameNetClearance")){const SN=globalThis.WaffleSameNetClearance;if(SN)stats.candidates+=SN.drc(doc,defs,{geo,R,flag})||0;else notes.push("Same-net clearance checks need the same-net clearance module (same-net-clearance.js).");}
    if(MORE_RULE_TYPES.some(active)){const MR=globalThis.WaffleMoreRules;if(MR){const mrDoc=netSet?getNetDoc():doc,mrGeo=netSet&&!pureNetWide?{...geo,pads:geo.pads.filter(p=>p.net&&netSet.has(p.net)),tracks:geo.tracks.filter(t=>t.net&&netSet.has(t.net)),vias:geo.vias.filter(v=>v.net&&netSet.has(v.net))}:geo;stats.candidates+=MR.drc(mrDoc,defs,{geo:mrGeo,R,active,flag,notes,scopeDoc:netSet?mrDoc:scopeDoc})||0;}else notes.push("Additional manufacturing and SMT checks need the more-rules module (more-rules.js).");}
    if(active("currentCapacity")){const CC=globalThis.WaffleIPC2152;if(CC)stats.candidates+=CC.drc(doc,defs,{rules:R.byType.currentCapacity,first:(t,o)=>R.first(t,o),flag,notes,geo,set,project:options.project,journal:options.journal})||0;else notes.push("Current capacity checks need the IPC-2152 module (ipc2152.js).");}
    if(active("creepage")){const K=globalThis.WaffleCreepage;if(K)stats.candidates+=K.drc(doc,defs,{geo,R,flag,notes,project:options.project})||0;else notes.push("Creepage checks need the creepage module (creepage.js).");}
    if(active("dfaSpacing")){const D=globalThis.WaffleDFA;if(D)D.drc(doc,defs,{rules:R.byType.dfaSpacing,flag,notes,stats});else notes.push("DFA spacing checks need the DFA module (dfa.js).");}
    if(active("componentClearance")){const C3=globalThis.WaffleCollision3D;if(C3)C3.drc(doc,defs,{rules:R.byType.componentClearance,flag,notes,stats,project:options.project,enclosure:options.enclosure,enclosureGap:options.enclosureGap,foldProgress:options.foldProgress});else notes.push("Component clearance checks need the 3D collision module (collision-3d.js).");}
    if(active("diffPairsRouting")&&R.pairs.size)diffPairCheck(geo,R,flag,doc,zText,netSet);
    if(active("width")||active("diffPairsRouting")){const IC=globalThis.WaffleImpedanceChecks;if(IC)IC.drc(doc,defs,{geo,R,flag,notes,sideSpan,project:options.project,boardNetsDoc:options.scopeDoc||doc});}/* impedance checks: window, neck-down, reference (impedance-checks.js) */
    // Rigid-flex: regions, bends, stiffeners (rigid-flex.js).
    let flexBoard=false;
    try{flexBoard=!!globalThis.WaffleRigidFlex?.regionsResolved(doc,defs).split;}catch(e){notes.push("Rigid-flex checks skipped: "+e.message);}
    if(flexBoard&&[...RIGID_FLEX].some(active))WaffleRigidFlex.check(doc,defs,{geo,active:t=>active(t)&&RIGID_FLEX.has(t),first:(t,o)=>R.first(t,o),flag,notes});
    if(flexBoard&&(active("flexRouting")||active("flexBuild"))){const FD=globalThis.WaffleFlexDRC;if(FD)FD.drc(doc,defs,{geo,active,first:(t,o)=>R.first(t,o),flag,notes});else notes.push("Flex routing and construction checks need the flex DRC module (flex-drc.js).");}
    // Starved thermals: obstacles that cut relief spokes below the rule minimum.
    if(active("polygonConnect")&&R.byType.polygonConnect.some(r=>r.minEntries>0)&&(doc.pcbDrawing?.pours||[]).some(r=>r.polygon!=null)){
      const P=globalThis.WafflePolygonPour;
      if(!P)notes.push("Polygon connect checks need the polygon pour module.");
      else{
        // A caller's intervening callbacks can change the board or project.
        const canReuse=copperReport&&typeof options.connections!=="function"&&!options.onRulePair;
        const checked=canReuse?copperReport:P.inspectCopper(scopeDoc,defs,{project:options.project});
        if(checked.state==="stale")notes.push("Polygon pours are out of date. Repour them to check thermal relief connections.");
        else if(checked.state!=="current")notes.push("Thermal relief checks are waiting for copper verification.");
        else{
          // Polygon by polygon, each with the objects that can be its targets (thermalTargets): a pass costs
          // the polygons' nets, not the polygons times every object. options.thermalPolygons (ids): only
          // these; options.thermalsBy (a Map): each checked polygon's findings.
          const regions=new Map(),only=options.thermalPolygons;let cx=null;
          for(const g of doc.pcbDrawing.pours)if(g.polygon!=null)(regions.get(g.polygon)||regions.set(g.polygon,[]).get(g.polygon)).push(g);
          const targets=thermalTargets(doc,defs,doc===scopeDoc?(netIdx??=itemNetIndex(scopeDoc)):itemNetIndex(doc));
          // (in pour order, as thermals() walks the board's polygons)
          const order=doc.items.filter(i=>i.kind==="polygon"&&regions.has(i.id)&&(!only||only.has(i.id))).map(i=>[P.settings(i).pourIndex,i]).sort((a,b)=>a[0]-b[0]);
          for(const [,polygon] of order){
            const start=violations.length,view={...doc,items:[polygon,...targets(P.settings(polygon).net)],pcbDrawing:{...doc.pcbDrawing,pours:regions.get(polygon.id)}};
            for(const t of P.thermals(view,defs,{project:options.project,compiled,connect:cx??=P.connectContext(doc,defs,{project:options.project,compiled})})){
              const r=R.first("polygonConnect",{net:t.net,layer:t.layer,span:sideSpan(t.layer),component:t.component});if(!r)continue;
              if(t.connected<r.minEntries)flag(r,{id:t.id,title:t.label+" ("+layerLabel(t.layer)+") "+t.net,
                detail:"Starved thermal: "+t.connected+" of "+t.entries+" relief spokes connected, minimum "+r.minEntries,at:t.at,connected:t.connected,entries:t.entries,required:r.minEntries});
            }
            options.thermalsBy?.set(polygon.id,violations.slice(start));
          }
        }
        if(options.thermalsBy)options.thermalsBy.state=checked.state;
      }
    }
    // All matched paths in this pass use the same per-net copper and pad graphs.
    const xsActive=Object.entries(xsBy).some(([type,rules])=>(!only||only.has(type))&&rules.length);
    const L=globalThis.WaffleLength;
    const timing=xsActive||active("matchedLengths")||active("delay")||active("matchedDelays")||active("relativeDelay");
    const routingIndex=timing&&L ? L.routingIndex(doc,defs,{project:options.project}) : undefined;
    if(active("length")||active("matchedLengths")){
      const lengths=globalThis.WaffleLength?.netLengths?netLengths(doc,defs,{viaHeights:options.viaHeights,...(netSet?{nets:netSet}:null)}):null;
      if(!lengths)notes.push("Length checks need the length module (length-tuning.js).");
      else if(!boardThickness(doc))notes.push("Board thickness is unknown, so via heights use a 1.6 mm board.");
      if(lengths&&active("length"))for(const e of lengths.values()){
        const r=R.first("length",{...netSubject(e.net),length:e.length});if(!r)continue;
        if(e.length+EPS<r.min)flag(r,{id:e.id,net:e.net,title:"Net "+e.net,what:"Length",actual:e.length,required:r.min,limit:"min",at:e.first});
        else if(r.max!=null&&e.length-EPS>r.max)flag(r,{id:e.id,net:e.net,title:"Net "+e.net,what:"Length",actual:e.length,required:r.max,limit:"max",at:e.first});
      }
      if(lengths&&active("matchedLengths"))for(const g of matchedGroups(doc,{compiled:R,nets:lengths.keys()})){
        // hs-series: a net through a series part (or in a stored xSignal) is matched source pin → part → load pin (WaffleLength.matchLength).
        const ML=globalThis.WaffleLength?.matchLength,xl=new Map(),mx=n=>{if(!ML)return null;if(!xl.has(n)){let x=null;try{x=ML(doc,defs,n,{routingIndex,project:options.project});}catch{x=null;}xl.set(n,x&&x.xSignal&&!x.unrouted?x:null);}return xl.get(n);};
        const r=R.byType.matchedLengths.find(x=>x.id===g.ruleId),len=n=>(mx(n)?.length??lengths.get(n)?.length)||0,seenXs=new Set();
        const target=Math.max(...g.nets.map(len));
        for(const n of g.nets){const e=lengths.get(n),xs=mx(n);if(xs){if(seenXs.has(xs.xSignal))continue;seenXs.add(xs.xSignal);}if(target-len(n)>r.tolerance+EPS)
          flag(r,{id:e?.id,net:n,title:"Net "+n+" against longest "+formatLength(target,"mm"),what:"Length",actual:len(n),required:target-r.tolerance,target,limit:"min",at:e?.first});}
        if(r.withinPair)for(const p of g.pairs){const skew=Math.abs(len(p.positive)-len(p.negative));
          if(skew>r.pairTolerance+EPS){const e=lengths.get(p.positive)||lengths.get(p.negative);
            flag(r,{id:e?.id,title:"Differential pair "+p.name+" ("+p.positive+" / "+p.negative+")",what:"Intra-pair skew",actual:skew,required:r.pairTolerance,limit:"max",at:e?.first,subject:{nets:[p.positive,p.negative].filter(Boolean)}});}}
      }
    }
    // Propagation Delay, Matched Delays and Relative Delay (timing-vision.js): delays from the layer stack.
    if(active("delay")||active("matchedDelays")||active("relativeDelay")){const T=globalThis.WaffleTiming;if(T)T.drc(doc,defs,{R,active,flag,notes,routingIndex,project:options.project,filterNets:netSet});else notes.push("Delay checks need the timing module (timing-vision.js).");}
    if(xsActive){const X=globalThis.WaffleXSignals;if(X)X.drc(doc,defs,{routingIndex,project:options.project,R:{...R,byType:{...R.byType,...xsBy}},active:t=>(!only||only.has(t))&&xsBy[t]?.length>0,flag,notes,filterNets:netSet});else notes.push("xSignal rules need the xSignals module (xsignals.js).");}
    // hs-rules: routing topology (topology.js), parallel segments (parallel-segment.js), return path (return-path.js).
    if((!only||only.has("routingTopology"))&&R.byType.routingTopology.some(r=>TOPO_CHECKED.has(r.topology))){const T=globalThis.WaffleTopology;if(T)T.drc(doc,defs,{R,flag,notes,project:options.project});else notes.push("Routing topology checks need the topology module (topology.js).");}
    if(active("parallelSegment")){const P=globalThis.WaffleParallelSegment;if(P)stats.candidates+=P.drc(doc,defs,{R,rules:R.byType.parallelSegment,flag,notes})||0;else notes.push("Parallel segment checks need the parallel segment module (parallel-segment.js).");}
    if(active("returnPath")){const RP=globalThis.WaffleReturnPath;if(RP)RP.drc(doc,defs,{R,rules:R.byType.returnPath,flag,notes,project:options.project,boardNetsDoc:options.scopeDoc||doc});else notes.push("Return path checks need the return path module (return-path.js).");}
    if(geo.unassigned&&active("clearance"))notes.push(geo.unassigned+" copper objects without a net were "+(pairedClearance?"checked for clearance against copper of a net, not against each other.":"not checked for clearance."));
    if(geo.excluded)notes.push(geo.excluded+" copper objects with unsupported shapes were not checked.");
    if((doc.pcbDrawing?.pours||[]).some(p=>!p.polygon)||(doc.notes||[]).some(n=>/polygon|pour|region/i.test(n)))notes.push("Imported copper pours and regions are not checked; Waffle polygon pours are checked for clearance and starved thermals.");
    const diagnostics=R.diagnostics.concat([...R.measurementIssues.values()]).filter(d=>!only||only.has(d.type));
    for(const d of diagnostics)flag(set.list.find(r=>r.id===d.ruleId),{id:d.objectId,what:"Rule scope",title:d.message,detail:d.message,scopeDiagnostic:d});
    const summary=set.list.filter(r=>ruleActive(set,r)&&(tallies.has(r.id)||CHECKED.has(r.type)||r.type==="routingTopology"&&TOPO_CHECKED.has(r.topology)/* hs-topology */)&&(!only||only.has(r.type))&&(flexBoard||!RIGID_FLEX.has(r.type))).map(r=>({id:r.id,name:r.name,type:r.type,priority:r.priority,count:tallies.get(r.id)?.count||0,description:describe(r,"mm"),...(set.ruleSets?{ruleSet:ruleSetOf(r)}:null)}));
    if(!netSet&&globalThis.WaffleRooms&&checkSelected(scopeDoc,"roomDefinition",options)){const room=WaffleRooms.drc(doc,defs,flag,tallies);if(room)summary.push(room);}
    if(!netSet&&!active("componentClearance")&&mode!=="online"&&(!options.scopeDoc||options.scopeDoc===doc)&&(!only||only.has("componentClearance"))&&globalThis.WaffleCollision3D?.hasEnclosure?.(doc,{enclosure:options.enclosure})){
      const encRow=WaffleCollision3D.drcEnclosure(doc,defs,{flag,tallies,notes,stats,project:options.project,enclosure:options.enclosure,enclosureGap:options.enclosureGap,foldProgress:options.foldProgress});
      if(encRow)summary.push(encRow);
    }
    const total=summary.reduce((n,r)=>n+r.count,0);
    return {violations,rules:summary,total,complete:!diagnostics.length,diagnostics,unassigned:geo.unassigned,excluded:geo.excluded,notes,emptyScopes:empty,
      ...(netSet?{checkedNets:[...netSet]}:null),
      stats:{...stats,objects:geo.objects,copper:geo.copper.length,silk:geo.silk.length,holes:geo.holes.length,ms:Math.round(now()-started)}};
  }
  // Board Outline Clearance: copper and opted-in overlay ink against the outer
  // outline and cutouts. Ink entirely outside the board is also a violation.
  function edgeCheck(doc,geo,legend,R,flag,notes,stats){
    const ol=Array.isArray(doc.outline)&&doc.outline.length>=3?doc.outline:null;
    if(!ol){notes.push("Board outline clearance needs a board outline.");return;}
    let holes=[];try{holes=(globalThis.WaffleBoardShape?.holes?.(doc)||[]).filter(h=>h.length>=3);}catch{holes=[];}
    const E=[];
    [ol,...holes].forEach((ring,k)=>{for(let n=0;n<ring.length;n++)E.push(feature({obj:-1,id:null,net:"",span:[0,127],label:k?"Board cutout":"Board edge"},[ring[n],ring[(n+1)%ring.length]],0));});
    const C=geo.copper;
    const reach=Math.max(...R.byType.boardOutlineClearance.map(r=>r.gap)),found=new Map(),off=new Map();
    for(const c of C){
      if(off.has(c.obj))continue;const at=c.at||c.core[0],cutout=holes.some(h=>inRing(at,h)),out=cutout||!inRing(at,ol);off.set(c.obj,out);
      const r=out&&R.first("boardOutlineClearance",c);
      if(r?.gap>0)found.set(c.obj,{r,id:c.id,title:c.label+(cutout?" inside a board cutout":" outside the board outline"),what:"Board edge",actual:0,required:r.gap,limit:"min",at});
    }
    stats.candidates+=pairs(C.concat(E),reach,(c,e)=>{
      if(off.get(c.obj))return;
      const r=R.first("boardOutlineClearance",c);if(!r)return;
      const g=pieceGap(c,e,r.gap);if(g.d+EPS>=r.gap)return;
      const p=found.get(c.obj);if(!p||g.d<p.actual)found.set(c.obj,{r,id:c.id,title:c.label+" ↔ "+e.label,what:"Board edge",actual:g.d,required:r.gap,limit:"min",at:g.at});
    },C.length);
    for(const {r,...v} of found.values())flag(r,v);
    if(!legend)return;
    if(legend.unavailable)notes.push(legend.unavailable+" overlay objects have unavailable or substituted artwork for board outline clearance.");
    const S=globalThis.WaffleBoardShape,shape=S?.fresh(doc);
    const rings=shape?[shape.contour,...(shape.cutouts||[])].map(c=>S.flattenContour(c,EPS)):[ol,...holes];
    const [outline,...cutouts]=rings;
    const boundaries=rings.flatMap((ring,k)=>ring.map((pt,n)=>feature({label:k?"Board cutout":"Board edge"},[pt,ring[(n+1)%ring.length]],0)));
    const rules=R.byType.boardOutlineClearance.filter(r=>r.includeOverlay),ink=[];
    for(const f of legend.features){
      const rule=rules.find(r=>r.m1(f));if(!rule||rule.gap<=EPS)continue;
      const base={id:f.id,what:"Board edge",required:rule.gap,limit:"min",
        subject:{kind:f.kind,layer:f.layer,...(f.slot?{legendPrimitive:f.slot}:null)}};
      let hit;
      for(const {core:[at]} of f.pieces||[f]){
        const cutout=cutouts.some(ring=>inRing(at,ring));
        if(cutout||!inRing(at,outline)){
          hit={...base,title:f.label+(cutout?" inside a board cutout":" outside the board outline"),actual:0,at};break;
        }
      }
      if(hit)flag(rule,hit);
      else ink.push({...f,rule,base});
    }
    const worst=new Map();
    stats.candidates+=pairs(ink.concat(boundaries),Math.max(...rules.map(r=>r.gap)),(f,e)=>{
      const prior=worst.get(f.obj),g=pieceGap(f,e,Math.min(prior?.actual??Infinity,f.rule.gap));
      if(g.d+EPS>=f.rule.gap||prior&&g.d>=prior.actual)return;
      worst.set(f.obj,{...f.base,title:f.label+" ↔ "+e.label,actual:g.d,at:g.at,rule:f.rule});
    },ink.length);
    for(const {rule,...v} of worst.values())flag(rule,v);
  }
  function diffPairCheck(geo,R,flag,board,zText,netSet){
    const byNet=new Map(),strictCrossing=globalThis.WaffleGeometry.strictCrossing;
    // At this magnitude in mm, endpoint projection rounds by far less than EPS.
    const boundsLimitMm=1e6;
    const boundedSegment=({a,b,w})=>Math.max(w,Math.abs(a[0]),Math.abs(a[1]),Math.abs(b[0]),Math.abs(b[1]))<=boundsLimitMm;
    for(const t of geo.tracks){if(!R.pairOfNet.has(t.net)||!(t.width>0)||t.points.length<2)continue;
      const list=byNet.get(t.net)||byNet.set(t.net,[]).get(t.net),cut=globalThis.WaffleRigidFlex?.piecesAlong;
      for(let n=1;n<t.points.length;n++){const a=t.points[n-1],b=t.points[n],pieces=cut?cut(board,[a,b]):null;
        if(pieces)for(const q of pieces)list.push({t,a:q.a,b:q.b,w:t.width,layer:t.item.layer||"Top",stack:q.stack});
        else list.push({t,a,b,w:t.width,layer:t.item.layer||"Top",stack:null});}}
    for(const p of R.pairs.values()){
      if(netSet&&!netSet.has(p.positive)&&!netSet.has(p.negative))continue;
      const P=byNet.get(p.positive)||[],N=byNet.get(p.negative)||[];if(!P.length&&!N.length)continue;
      const rulesByLayer=new Map();
      const ruleAt=(layer,stack)=>{
        let byStack=rulesByLayer.get(layer);
        if(!byStack)rulesByLayer.set(layer,byStack=new Map());
        if(byStack.has(stack))return byStack.get(stack);
        const r=R.first("diffPairsRouting",{net:p.positive,pair:p.name,layer,span:sideSpan(layer)});
        const found=r?{r,c:constraint(r,layer,null,board,R.profiles,stack),pf:profileAt(r,layer,board,R.profiles,stack)}:null;
        byStack.set(stack,found);
        return found;
      };
      const widthSeen=new Set();
      for(const s of [...P,...N]){
        const m=ruleAt(s.layer,s.stack);if(!m||widthSeen.has(s.t.obj))continue;
        if(s.w+EPS<m.c.widthMin){widthSeen.add(s.t.obj);flag(m.r,{id:s.t.id,title:"Pair "+p.name+" · "+s.t.label,what:"Pair width",actual:s.w,required:m.c.widthMin,limit:"min",at:s.t.at});}
        else if(m.c.widthMax!=null&&s.w-EPS>m.c.widthMax){widthSeen.add(s.t.obj);flag(m.r,{id:s.t.id,title:"Pair "+p.name+" · "+s.t.label,what:"Pair width",actual:s.w,required:m.c.widthMax,limit:"max",at:s.t.at});}
      }
      const gaps=new Map();
      for(const a of P){
        let m, loX=-Infinity, loY=-Infinity, hiX=Infinity, hiY=Infinity;
        for(const b of N){
          if(a.layer!==b.layer)continue;
          if(m===undefined){
            m=ruleAt(a.layer,a.stack);
            if(m&&boundedSegment(a)){
              const reach=Math.max(0,m.c.gapMin,m.pf&&m.c.gapMax!=null?2*m.c.gapMax:0);
              const pad=a.w/2+reach+EPS;
              loX=Math.min(a.a[0],a.b[0])-pad;loY=Math.min(a.a[1],a.b[1])-pad;
              hiX=Math.max(a.a[0],a.b[0])+pad;hiY=Math.max(a.a[1],a.b[1])+pad;
            }
          }
          if(!m)continue;
          const r=b.w/2;
          const outside=(b.a[0]<loX-r&&b.b[0]<loX-r)||(b.a[0]>hiX+r&&b.b[0]>hiX+r)||
            (b.a[1]<loY-r&&b.b[1]<loY-r)||(b.a[1]>hiY+r&&b.b[1]>hiY+r);
          // The legacy zero branch can report a crossing for disjoint nearly collinear segments.
          if(outside&&boundedSegment(b)&&!strictCrossing(a.a,a.b,b.a,b.b))continue;
          const c=closestSegments(a.a,a.b,b.a,b.b),g=Math.max(0,c.d-a.w/2-b.w/2);
          if(g+EPS<m.c.gapMin){const key=a.t.obj+"/"+b.t.obj,prev=gaps.get(key);
            if(!prev||g<prev.actual)gaps.set(key,{r:m.r,id:a.t.id,otherId:b.t.id,title:"Pair "+p.name+" · "+a.t.label+" ↔ "+b.t.label+(m.pf?zText(m.pf,{w:a.w,s:g}):""),what:"Pair gap",actual:g,required:m.c.gapMin,limit:"min",at:mid(c.pa,c.pb)});}
          // Impedance profile: coupled (parallel, near) segments wider apart than the profile allows.
          else if(m.pf&&m.c.gapMax!=null&&g-EPS>m.c.gapMax&&g<2*m.c.gapMax){
            const ux=a.b[0]-a.a[0],uy=a.b[1]-a.a[1],vx=b.b[0]-b.a[0],vy=b.b[1]-b.a[1],lu=Math.hypot(ux,uy),lv=Math.hypot(vx,vy);
            if(lu>EPS&&lv>EPS&&Math.abs(ux*vy-uy*vx)/(lu*lv)<.05){const key=a.t.obj+"/"+b.t.obj;
              if(!gaps.has(key))gaps.set(key,{r:m.r,id:a.t.id,otherId:b.t.id,title:"Pair "+p.name+" · "+a.t.label+" ↔ "+b.t.label+zText(m.pf,{w:a.w,s:g}),what:"Impedance gap",actual:g,required:m.c.gapMax,limit:"max",at:mid(c.pa,c.pb)});}
          }
        }
      }
      for(const {r,...v} of gaps.values())flag(r,v);
      // Uncoupled length: sampled track length farther than the max gap from the other net.
      let worst=null;
      for(const [own,other] of [[P,N],[N,P]]){
        let uncoupled=0,at=null,id=null,rule=null, matesByLayer;
        for(const s of own){
          const m=ruleAt(s.layer,s.stack);if(!m||m.c.maxUncoupled==null)continue;rule=m;
          if(!matesByLayer){
            // Build ordered mate buckets once, when this side first needs them.
            matesByLayer=new Map();
            for(const mate of other){
              let list=matesByLayer.get(mate.layer);
              if(!list)matesByLayer.set(mate.layer,list=[]);
              list.push(mate);
            }
          }
          const len=dist(s.a,s.b),steps=Math.max(1,Math.min(200,Math.ceil(len/.1)));
          const mates=matesByLayer.get(s.layer);
          for(let k=0;k<steps;k++){
            const q=[s.a[0]+(s.b[0]-s.a[0])*(k+.5)/steps,s.a[1]+(s.b[1]-s.a[1])*(k+.5)/steps];
            const coupled=mates?.some(o=>dist(q,project(q,o.a,o.b))-o.w/2-s.w/2<=m.c.gapMax+EPS);
            if(!coupled){uncoupled+=len/steps;if(!at){at=q;id=s.t.id;}}
          }
        }
        if(rule&&uncoupled-EPS>rule.c.maxUncoupled&&(!worst||uncoupled>worst.actual))worst={r:rule.r,id,title:"Differential pair "+p.name,what:"Uncoupled length",actual:uncoupled,required:rule.c.maxUncoupled,limit:"max",at};
      }
      if(worst){const {r,...v}=worst;flag(r,v);}
    }
  }
  // Legacy check: clearance, width and via rules only. Issue records keep the
  // version 1 keys: rule is "clearance", "trackWidth", "viaDrill" or "viaDiameter".
  function check(doc,defs,rules=defaults()) {
    validate(rules,{allowFuture:true,allowUnknown:true});
    if(doc.kind!=="pcb")throw Error("Open a PCB layout to check board rules.");
    const out=drc(doc,defs,rules,{types:["clearance","width","viaStyle"],legacyLabels:true,limit:Infinity});
    const key=v=>v.type==="clearance"?"clearance":v.type==="width"?"trackWidth":v.field==="diameter"?"viaDiameter":"viaDrill";
    const issues=out.violations.map(v=>{
      const issue={rule:key(v),id:v.id,title:v.title,actual:v.actual,required:v.required,source:v.source};
      if(v.otherId)issue.otherId=v.otherId;if(v.limit==="max")issue.limit="max";
      return issue;
    });
    issues.sort((a,b)=>(a.actual-a.required)-(b.actual-b.required));
    return {issues,unassigned:out.unassigned,excluded:out.excluded,...(!out.complete?{complete:false,diagnostics:out.diagnostics}:null)};
  }

  // ---------------------------------------------------------------- descriptions
  // A rule's constraints as "Label=value" parts. Reports and exports join them with spaces (constraintText,
  // describe); the editors show "Label value" pairs joined by " · " with a space before each unit (constraintLabel).
  function constraintParts(r,unit="mm"){
    const t=TYPES[r.type],len=v=>formatLength(v,unit,true),parts=[];
    for(const f of t.fields){
      const v=r[f.key];
      if(f.kind==="length"){if(v!=null&&!(r.type==="matchedLengths"&&f.key==="pairTolerance"&&!r.withinPair))parts.push(f.label.replace(/^(Min|Max|Preferred) /,"$1 ")+"="+len(v));}
      else if(f.kind==="ps"){if(v!=null&&!(r.type==="matchedDelays"&&f.key==="pairTolerance"&&!r.withinPair))parts.push(f.label.replace(/ \(ps\)$/,"").replace(/^(Min|Max) /,"$1 ")+"="+v+"ps");}
      else if(f.kind==="volts")parts.push("Supply voltage="+v+"V");
      else if(f.kind==="amps")parts.push(v>0?"Current="+v+"A":"Current=Net or Class currents");
      else if(f.kind==="bool"){if(v!=null)parts.push(f.label.replace(/ \(.*\)$/,"")+"="+(v?"Yes":"No"));}
      else if(f.kind==="choice"){if(!(r.type==="polygonConnect"&&r.style==="polygon"&&f.key!=="style"))parts.push(f.label+"="+(f.options.find(([k])=>k===v)?.[1]||v));}
      else if(f.kind==="integer")parts.push(/\s*\(°\)$/.test(f.label)?f.label.replace(/\s*\(°\)$/,"")+"="+v+"°":f.label+"="+v);
      else if(f.kind==="profile"){if(v)parts.push("Impedance profile="+v);}
      else if(f.kind==="layers")parts.push(v.length?"Not on "+v.map(layerLabel).join(", "):"All layers");
      else if(f.kind==="dfaMatrix")parts.push("Matrix="+v.length+" package pairs");
      else if(f.kind==="clearanceMatrix"){if(v)for(const k of CLEAR_PAIRS)if(own(v,k)){const [a,b]=k.split("-");parts.push(clearLabel(a)+"–"+clearLabel(b)+"="+len(v[k]));}}
      else if(f.kind==="connectTable"){for(const [k,row] of Object.entries(v))parts.push(CONNECT_KINDS.find(([x])=>x===k)[1]+"{"+Object.entries(row).map(([a,b])=>a+"="+(typeof b==="number"&&a!=="entries"&&a!=="angle"?len(b):b)).join(",")+"}");}
      else if(v&&Object.keys(v).length)parts.push(Object.keys(v).length+" layer overrides");
    }
    return parts;
  }
  function constraintText(r,unit="mm"){return constraintParts(r,unit).join(" ")||"No attributes";}
  function constraintLabel(r,unit="mm"){
    return constraintParts(r,unit).map(p=>p.replace("="," ").replace(/(\d)(mm|mil|ps|V|A)\b/g,"$1\u00a0$2")).join(" · ")||"No attributes";
  }
  // Waffle's own names on screen in sentence case ("Same-Net Clearance" → "Same-net clearance"); acronyms stay.
  const sentence=t=>String(t).replace(/(?<=\S[ -])([A-Z])(?=[a-z])/g,c=>c.toLowerCase());
  const clearLabel=k=>CLEAR_KINDS[CK_INDEX.get(k)][1].replace(/ /g,"");
  // Altium style: "Clearance Constraint (Min clearance=0.2mm) (All),(All)".
  function describe(r,unit="mm"){
    const t=TYPES[r.type];
    const displayScope=s=>scopeQuery(globalThis.WaffleDesignQueryRecord?.toSelector(s)||s);
    return t.title+" Constraint ("+constraintText(r,unit)+") ("+displayScope(r.scope)+")"+(t.two?",("+displayScope(r.scope2)+")":"");
  }

  // ---------------------------------------------------------------- Altium source records
  function altiumLength(text,signed,upper=MAX_LENGTH){
    const m=/^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(mm|mil|inch|in|um|µm)\s*$/i.exec(text||"");
    if(!m)return null;
    const n=Math.round(Number(m[1])*TO_MM[m[2].toLowerCase()]*1e6)/1e6;
    return signed?(Math.abs(n)<=100?n:null):(n>=0&&n<=upper?n:null);
  }
  function altiumLayer(text){
    const s=String(text).toUpperCase().replace(/[\s_-]/g,"");
    const m=/^(?:MIDLAYER|MID|INNER)(\d+)$/.exec(s);if(m&&+m[1]>=1&&+m[1]<=30)return "Inner "+(+m[1]);
    return {TOP:"Top",TOPLAYER:"Top",BOTTOM:"Bottom",BOTTOMLAYER:"Bottom",TOPOVERLAY:"Silk",BOTTOMOVERLAY:"Bottom silk",TOPSOLDER:"Top mask",
      BOTTOMSOLDER:"Bottom mask",TOPPASTE:"Top paste",BOTTOMPASTE:"Bottom paste",MULTILAYER:"Multi"}[s]||null;
  }
  function sourceLayerMap(board){
    if(board?.stackup?.source!=="Altium")return board?.sourceRuleLayers ?? null;
    const layers=board.stackup.layers||[],signalKeys=new Set(layers.filter(l=>l.type==="Signal").map(l=>l.key));
    const map={};
    for(const l of layers)if(l.type==="Plane"&&l.key)map[l.key]=null;
    if(signalKeys.has("Top")&&signalKeys.has("Bottom"))for(let i=1;i<=30;i++){
      const key="Inner "+i;
      if(!signalKeys.has(key))map[key]=null;
    }
    if(board.sourceRuleLayers)return {...map,...board.sourceRuleLayers};
    // Earlier imports retained reordered signal IDs in this diagnostic and the actual layer stack.
    const prefix="Mid layers were renumbered to their stack order: ";
    const note=board.notes?.find(n=>typeof n==="string"&&n.startsWith(prefix));
    if(note){
      const moves=note.slice(prefix.length).replace(/\.$/,"").split(", ").map(s=>/^(Inner [1-9]\d?) → (Inner [1-9]\d?)$/.exec(s));
      if(moves.every(Boolean)){
        for(const [,from,to] of moves)map[to]=null;
        for(const [,from,to] of moves)map[from]=to;
      }
    }
    return map;
  }
  function sourceLayer(text,map){
    const key=altiumLayer(text);
    return key&&map&&own(map,key)?map[key]:key;
  }
  // The Waffle layer a board's source rule records mean by an Altium layer name (MIDLAYER2, MID LAYER 2), or
  // null for none of its signal layers: the Altium exporter renames a retained record's per-layer fields with it.
  const sourceLayerOf=board=>{const map=sourceLayerMap(board);return text=>sourceLayer(text,map);};
  function altiumScope(expr,layerMap){
    // @ts-ignore CommonJS entry point. Browser and worker loaders declare the translator.
    if (!globalThis.WaffleQueryExchange && typeof module!=="undefined" && typeof require==="function") require("../query/query-exchange.js");
    return globalThis.WaffleQueryExchange?.fromAltium(expr,{layer:name=>sourceLayer(name,layerMap)}) ||
      {ok:false,diagnostics:[{code:"query-reader-unavailable",message:"The Altium scope translator is unavailable.",span:[0,String(expr).length]}]};
  }
  const sourceSelector=scope=>globalThis.WaffleDesignQueryRecord?.toSelector(scope);
  const FROM_ALTIUM={
    clearance:{gap:"GAP"},width:{min:"MINLIMIT",preferred:["PREFEREDWIDTH","PREFERREDWIDTH"],max:"MAXLIMIT"},
    viaStyle:{diameterMin:"MINWIDTH",diameterPreferred:"WIDTH",diameterMax:"MAXWIDTH",holeMin:"MINHOLEWIDTH",holePreferred:"HOLEWIDTH",holeMax:"MAXHOLEWIDTH"},
    // Designer 26 writes the gap as MINLIMIT / MOSTFREQGAP / MAXLIMIT and the width per layer (TOPLAYER_MINWIDTH,
    // ...; docs/design/altium-pairs-xsignals-format.md); older records MINWIDTH / MINGAP.
    diffPairsRouting:{widthMin:["MINWIDTH","TOPLAYER_MINWIDTH"],widthPreferred:["PREFEREDWIDTH","PREFERREDWIDTH","TOPLAYER_PREFWIDTH"],widthMax:["MAXWIDTH","TOPLAYER_MAXWIDTH"],gapMin:["MINGAP","MINLIMIT"],gapPreferred:["PREFEREDGAP","PREFERREDGAP","MOSTFREQGAP"],gapMax:["MAXGAP","MAXLIMIT"],maxUncoupled:"MAXUNCOUPLEDLENGTH"},
    routingCorners:{setbackMin:"MINSETBACK",setbackMax:"MAXSETBACK"},
    solderMask:{expansion:"EXPANSION"},pasteMask:{expansion:"EXPANSION"},annularRing:{min:"MINIMUMRING"},holeSize:{min:"MINLIMIT",max:"MAXLIMIT"},
    fabricationTestpoint:{minSize:"MINSIZE",preferredSize:"PREFEREDSIZE",maxSize:"MAXSIZE",minHole:"MINHOLESIZE",preferredHole:"PREFEREDHOLESIZE",maxHole:"MAXHOLESIZE"},
    polygonConnect:{},boardOutlineClearance:{gap:["GENERICCLEARANCE","GAP"]},componentHeight:{min:"MINHEIGHT",preferred:"PREFHEIGHT",max:"MAXHEIGHT"},
    componentClearance:{gap:"GAP",vertical:"VERTICALGAP"},holeToHole:{gap:"GAP"},silkToMask:{gap:["MINSILKSCREENTOMASKGAP","GAP"]},silkToSilk:{gap:["SILKTOSILKCLEARANCE","GAP"]},length:{min:"MINLIMIT",max:"MAXLIMIT"},matchedLengths:{tolerance:"TOLERANCE"}
  };
  const sourceOnly={
    assemblytestpoint:"Assembly probe size, grid and access require an assembly testpoint rule.",
    assemblytestpointusage:"Assembly probe assignments require a testpoint usage rule.",
    fabricationtestpointusage:"Fabrication probe assignments require a testpoint usage rule.",
    planeconnect:"This governs connections on internal power planes. Supported global styles can be applied to the imported plane geometry. Other scope or connection settings remain in this record.",
    planeclearance:"This is an internal power-plane gap. A supported global gap can be applied to the imported plane geometry. It is not a positive-copper clearance rule.",
    minimumsoldermasksliver:"The fabrication preset checks mask webs. It cannot enforce this board rule on every mask opening.",
    netantennae:"The Altium rule is retained for reference. PCB editor DRC shows a separate warning for open track ends. Run the rule in Altium to check its source scope, stub-length tolerance, and via-terminated stubs.",
    silktoboardregionclearance:"The native outline check covers copper. This rule checks legends against board regions.",
    roomdefinition:"Altium room membership and placement constraints have no equivalent rule-book entry.",
    fanoutcontrol:"Altium package predicates, BGA direction and via-grid settings cannot be enforced together by the native fanout tool."
  };
  const notMapped=reason=>({rule:null,reason});
  const altiumBool=v=>/^(?:true|t|1)$/i.test(v)?true:/^(?:false|f|0)$/i.test(v)?false:null;
  function connectFields(p,prefix){
    const style={direct:"direct",relief:"relief",noconnect:"none",none:"none"}[String(p[prefix+"CONNECTSTYLE"]||"").toLowerCase()];
    const angle=/^(45|90)(?:\s*(?:angle|deg(?:rees?)?|°))?$/i.exec(p[prefix+"POLYGONRELIEFANGLE"]||p[prefix+"RELIEFANGLE"]||"");
    const entries=Number(p[prefix+"RELIEFENTRIES"]),conductorWidth=altiumLength(p[prefix+"RELIEFCONDUCTORWIDTH"]),airGap=altiumLength(p[prefix+"AIRGAPWIDTH"]);
    if(!style||!angle||![2,4].includes(entries)||conductorWidth==null||airGap==null)return null;
    return {style,angle:Number(angle[1]),entries,conductorWidth,airGap};
  }
  function altiumRuleScope(row,side){
    const value=side===1?row.first:row.second,key="SCOPE"+side+"EXPRESSION";
    // Modern records can omit an irrelevant side. An explicitly empty expression is not All.
    return value || (own(row.fields,key)||own(row.fields,"%UTF8%"+key) ? "" : "All");
  }
  function convertAltium(row,board,layerMap=sourceLayerMap(board),translated){
    const p=Object.assign(Object.create(null),row.fields);
    for(const [k,v] of Object.entries(row.fields))if(k.startsWith("%UTF8%"))p[k.slice(6)]=v;
    const kind=String(row.kind).toLowerCase(),type=ORDER.find(t=>TYPES[t].altium.toLowerCase()===kind);
    if(own(sourceOnly,kind))return notMapped(sourceOnly[kind]);
    if(!type||!own(FROM_ALTIUM,type)&&!["short","unrouted","routingPriority","routingLayers","routingTopology","layerPairs","supplyNets","modifiedPolygon","acuteAngle","viasUnderSmd"].includes(type))return notMapped("Waffle has no "+(row.kind||"unnamed")+" source rule conversion.");
    const t=TYPES[type],first=translated?.[0] || altiumScope(altiumRuleScope(row,1),layerMap);
    if(!first.ok)return notMapped("Scope 1: "+first.diagnostics[0].message);
    const scope=first.scope;
    if(p.LAYERKIND&&!/^SameLayer$/i.test(p.LAYERKIND))return notMapped("Layer relationship "+p.LAYERKIND+" has no equivalent for this rule.");
    if(p.ENABLED!=null&&altiumBool(p.ENABLED)==null)return notMapped("The source enable setting is unrecognised.");
    if(row.priority&&!/^\d+$/.test(row.priority))return notMapped("The source priority is unrecognised.");
    const props={enabled:row.enabled,comment:(p.COMMENT||p.DESCRIPTION||"").slice(0,4000),scope},warnings=[];
    if(t.two){
      const second=translated?.[1] || altiumScope(altiumRuleScope(row,2),layerMap);
      if(!second.ok)return notMapped("Scope 2: "+second.diagnostics[0].message);
      props.scope2=second.scope;
    } else if(!/^all$/i.test(altiumRuleScope(row,2))){
      // Pours connect to pads/vias on their own net. This secondary membership can be projected onto the polygon.
      const second=translated?.[1] || altiumScope(altiumRuleScope(row,2),layerMap);
      if(!second.ok)return notMapped("Scope 2: "+second.diagnostics[0].message);
      const other=second.scope;
      if(type==="polygonConnect"&&sourceSelector(scope)?.kind==="all"&&["net","netclass"].includes(sourceSelector(other)?.kind))props.scope=other;
      else return notMapped("The native rule has one scope. Source scope 2 is "+row.second+".");
    }
    if(type==="clearance"&&p.NETSCOPE&&!/^DifferentNets$/i.test(p.NETSCOPE))return notMapped("The source net relationship is "+p.NETSCOPE+". Native clearance checks different nets.");
    if(p.NETSCOPE&&!/^(?:DifferentNets|AnyNet)$/i.test(p.NETSCOPE))return notMapped("The source net relationship "+p.NETSCOPE+" has no equivalent for this rule.");
    if(type==="holeToHole"&&p.ALLOWSTACKEDMICROVIAS!=null){
      props.allowStackedMicrovias=altiumBool(p.ALLOWSTACKEDMICROVIAS);
      if(props.allowStackedMicrovias==null)return notMapped("The source stacked-microvia permission is unrecognised.");
    }
    if(type==="holeSize"&&p.ABSOLUTEVALUES!=null&&altiumBool(p.ABSOLUTEVALUES)!==true)return notMapped("The source hole limits are not absolute diameters.");
    if(type==="componentClearance"){
      if(p.COLLISIONCHECKMODE!=="3"||[p.CHECKBYCOMPONENTBOUNDARY,p.CHECKCLEARANCEBYCOMPONENTBOUNDARY].some(v=>v!=null&&altiumBool(v)!==false))
        return notMapped("This component collision mode or boundary setting needs evaluation in Altium.");
      const skip=altiumBool(p.DONOTCHECKWITHOUT3DBODY??"FALSE");
      if(skip==null)return notMapped("The source option for components without a 3D body is unrecognised.");
      props.mode="authored";props.fold="flat";props.board=false;props.skipMissingBody=skip;
      warnings.push("Checks placed polygonal extrusions with one straight-sided outline. STEP models, curves and perforated bodies need their exact solids. "+
        (skip?"The source excludes components without a 3D body.":"Components without a 3D body need their source selection boundary and component height."));
    }
    if(type==="silkToMask"){
      const exposed=altiumBool(p.CLEARANCETOEXPOSEDCOPPER??"FALSE");
      if(exposed==null)return notMapped("The source silk reference surface is unrecognised.");
      props.exposedCopper=exposed;
      warnings.push("Checks overlay lines and plotted legend text against pad "+(exposed?"exposed copper":"mask openings")+". Foreign font geometry can differ from Altium; vias and independent mask primitives are not checked.");
    }
    if(type==="fabricationTestpoint"){
      const top=altiumBool(p.ALLOWSIDETOP),bottom=altiumBool(p.ALLOWSIDEBOTTOM);
      if(top==null||bottom==null)return notMapped("The record has no explicit allowed testpoint sides.");
      props.allowTop=top;props.allowBottom=bottom;
      warnings.push("The native check verifies assigned fabrication probes' side, drill and circular land diameter. Grid, body and other clearances, non-circular lands and automatic probe placement require Altium.");
    }
    if(type==="boardOutlineClearance"){
      // Only split and cavity cells are independent of the board edges we check.
      const cells=(p.OBJECTCLEARANCES||"").split(";").map(c=>c.trim()).filter(Boolean);
      if(cells.some(c=>!/^ClearanceObj_(?:Arc|Track|SMDPad|THPad|Via|Fill|Poly|Polygon|Region|Text)-ClearanceObj_(?:SplitBarrior|SplitBarrier|SplitContinuation|CavityEdge):\d+$/i.test(c)))
        return notMapped("The source has individual object-to-edge distances that the native outline rule cannot express.");
      if(p.GAP&&p.GENERICCLEARANCE&&altiumLength(p.GAP)!==altiumLength(p.GENERICCLEARANCE))
        return notMapped("The source default outline gaps differ.");
      props.includeOverlay=true;
      warnings.push("Checks copper and available overlay primitives at the outline and cutouts. Cavity and split edges and unimported artwork require Altium.");
    }
    if(type==="unrouted"&&altiumBool(p.CHECKBADCONNECTIONS))warnings.push("Disconnected nets are checked. Altium's additional incomplete-connection test is unavailable.");
    if(type==="matchedLengths"&&[p.CHECKDIFFPAIRVSDIFFPAIR,p.CHECKXSIGNALS,p.CHECKOTHERS].some(v=>v!=null)){
      // A scope selecting only xSignals has no standalone nets or differential pairs to compare.
      const xs=["xsignal","xsignalclass"].includes(sourceSelector(scope)?.kind);
      if(!xs||altiumBool(p.CHECKXSIGNALS)!==true||altiumBool(p.CHECKNETSINDIFFPAIR)!==false)
        return notMapped("Altium selects separate comparison groups for pair members, other pairs, xSignals and other nets. The native rule cannot express this combination.");
    }
    for(const [key,names] of Object.entries(FROM_ALTIUM[type]||{})){
      const f=t.fields.find(x=>x.key===key),raw=[].concat(names).map(n=>p[n]).find(v=>v!=null&&v!=="");
      const v=raw==null?null:altiumLength(raw,f.signed,f.upper);
      if(raw!=null&&v==null)return notMapped(f.label+" "+raw+" is not a length Waffle can read.");
      if(v!=null)props[key]=v;else if(!f.optional)return notMapped("The record has no "+f.label.toLowerCase()+".");
      else props[key]=null;
    }
    if(type==="silkToSilk"&&props.gap>0)warnings.push("Checks overlay lines between different owners. Text and additional legend geometry are retained in the source rule.");
    if(type==="componentClearance"&&!(props.gap>0&&props.vertical>0))return notMapped("A zero-gap or zero-height contact requires an exact face intersection test.");
    if(type==="width"||type==="diffPairsRouting"){
      const impedance=altiumBool(p.IMPEDANCEPROFILEDRIVEN);
      if(p.IMPEDANCEPROFILEDRIVEN!=null&&impedance==null)return notMapped("The impedance-profile setting is unrecognised.");
      if(impedance){
        const pid=String(p.IMPEDANCEPROFILEID||"").trim().toLowerCase();
        const allowed=t.fields.find(f=>f.key==="impedanceProfile")?.profileTypes||[];
        const profiles=board?.stackup?.impedanceProfiles;
        const matched=pid&&Array.isArray(profiles)?profiles.find(x=>typeof x?.id==="string"&&x.id.toLowerCase()===pid&&allowed.includes(x.type)):null;
        if(matched)props.impedanceProfile=matched.id;
        else warnings.push("Uses the saved dimensions. The linked Altium impedance profile and target constraints are retained in the source rule.");
      }
      const noSignalLayer="Per-layer constraints for signal layers absent from the board stack are retained in the source record.";
      const fields={MINWIDTH:"widthMin",PREFWIDTH:"widthPreferred",MAXWIDTH:"widthMax",MINGAP:"gapMin",PREFGAP:"gapPreferred",MAXGAP:"gapMax"},layers={};
      for(const [field,raw] of Object.entries(p)){
        const m=/^(TOPLAYER|BOTTOMLAYER|MIDLAYER\d+)_(MINWIDTH|PREFWIDTH|MAXWIDTH|MINGAP|PREFGAP|MAXGAP)$/.exec(field);
        if(!m)continue;
        const key=fields[m[2]],base=layerValueKey(type,key),spec=t.fields.find(f=>f.key===base);
        if(!spec)continue;
        const l=sourceLayer(m[1],layerMap),value=altiumLength(raw,false,spec.upper);
        if(value==null)return notMapped("The layer constraint "+field+" cannot be represented.");
        if(!l){
          if(!altiumLayer(m[1]))return notMapped("The source layer "+m[1]+" is unrecognised.");
          if(value!==props[base]&&!warnings.includes(noSignalLayer))warnings.push(noSignalLayer);
          continue;
        }
        if(type==="width"||value!==props[base])(layers[l]||(layers[l]={}))[key]=value;
      }
      if(Object.keys(layers).length)props.layers=layers;
    }
    if(type==="clearance"){
      if(p.IGNOREPADTOPADCLEARANCEINFOOTPRINT!=null){
        const ignore=altiumBool(p.IGNOREPADTOPADCLEARANCEINFOOTPRINT);if(ignore==null)return notMapped("The footprint pad-pair setting is unrecognised.");
        if(ignore)props.ignoreFootprintPadPairs=true;
      }
      const map={track:"track",arc:"arc",smdpad:"smd",thpad:"th",via:"via",fill:"fill",poly:"poly",polygon:"poly",region:"region",text:"text",hole:"hole"},cells={},unknown=[];
      for(const part of (p.OBJECTCLEARANCES||"").split(";").map(x=>x.trim()).filter(Boolean)){
        const m=/^ClearanceObj_(\w+)-ClearanceObj_(\w+):\s*(\S+)$/i.exec(part),a=m&&map[m[1].toLowerCase()],b=m&&map[m[2].toLowerCase()];
        if(!a||!b||a==="hole"&&b==="hole"){unknown.push(part);continue;}
        const v=/^\d+(\.\d+)?$/.test(m[3])?Math.round(Number(m[3])*MIL/10000*1e6)/1e6:altiumLength(m[3]);
        if(v==null||!(v>=0)||v>MAX_LENGTH)return notMapped("Invalid distance for clearance cell "+part+".");
        if(a==="hole"||b==="hole"||Math.abs(v-props.gap)>1e-6)cells[clearKey(a,b)]=v;
      }
      if(Object.keys(cells).length)props.objects=cells;
      if(unknown.length)warnings.push("Clearance matrix cells not read: "+unknown.join("; ")+".");
    }
    if(type==="polygonConnect"){
      // RELIEFENTRIES describes the geometry to build, not a separate DRC minimum.
      props.minEntries=0;
      const prefixes=[["th","THPAD."],["smd","SMDPAD."],["via","VIA."]],perKind=prefixes.some(([,s])=>Object.keys(p).some(k=>k.startsWith(s)));
      const base=p.CONNECTSTYLE!=null?connectFields(p,""):null;
      if(p.CONNECTSTYLE!=null&&!base)return notMapped("The polygon connection style, thermal width, air gap, entry count or angle is unsupported.");
      if(perKind){
        const kinds={};
        for(const [kind,prefix] of prefixes){
          kinds[kind]=connectFields(p,prefix);
          if(!kinds[kind])return notMapped("The polygon connection settings for "+prefix.slice(0,-1)+" are incomplete or unsupported.");
        }
        // The table covers all three native connection subjects. The TH row supplies the editor's base display.
        Object.assign(props,base||kinds.th,{kinds});
      }else if(base)Object.assign(props,base);else return notMapped("The record has no polygon connection settings.");
    }
    if(type==="routingLayers"){
      props.excluded=(board?.stackup?.layers||[]).filter(l=>l.type==="Plane"&&l.key).map(l=>l.key);
      let found=false;
      for(const [key,value] of Object.entries(p)){
        if(!key.endsWith("_V5"))continue;
        const name=key.slice(0,-3),layer=sourceLayer(name,layerMap),allowed=altiumBool(value);
        if(!altiumLayer(name)||allowed==null)return notMapped("Routing-layer setting "+key+" cannot be represented.");
        if(layer&&!allowed&&!props.excluded.includes(layer))props.excluded.push(layer);
        found=true;
      }
      if(!found)return notMapped("The source record does not specify allowed routing layers.");
    }
    if(type==="solderMask"){
      for(const [field,key] of [["ISTENTINGTOP","tentTop"],["ISTENTINGBOTTOM","tentBottom"]]){
        if(p[field]==null)continue;props[key]=altiumBool(p[field]);
        if(props[key]==null)return notMapped("The solder-mask setting "+field+" is unrecognised.");
      }
    }
    if(type==="modifiedPolygon"){
      // Omitted flags mean No, confirmed by the shipped PiDP-11 Altium DRC report.
      props.allowModified=altiumBool(p.ALLOWMODIFIED??p.ALLOWUNPOURED??"FALSE");props.allowShelved=altiumBool(p.ALLOWSHELVED??"FALSE");
      if(props.allowModified==null||props.allowShelved==null)return notMapped("The polygon-state permissions are unrecognised.");
    }
    if(type==="layerPairs"){props.enforce=altiumBool(p.ENFORCE);if(props.enforce==null)return notMapped("The layer-pair enforcement setting is missing or unrecognised.");}
    if(type==="short"){props.allowed=altiumBool(p.ALLOWED);if(props.allowed==null)return notMapped("The source short-circuit permission is missing or unrecognised.");}
    if(type==="routingPriority"){const n=Number(p.ROUTINGPRIORITY);if(!/^\d+$/.test(p.ROUTINGPRIORITY||"")||n>100)return notMapped("The routing priority is outside the native 0–100 range.");props.value=n;}
    if(type==="routingCorners"){const s=String(p.CORNERSTYLE||"").toLowerCase();props.style=/^90(?:[ -]?deg(?:ree)?s?)?$/.test(s)?"90":/^(round(?:ed)?|arc)$/.test(s)?"rounded":/^45(?:[ -]?deg(?:ree)?s?)?$/.test(s)?"45":null;if(!props.style)return notMapped("The source corner style "+s+" is unsupported.");}
    if(type==="routingTopology"){const s=String(p.TOPOLOGY||"").toLowerCase().replace(/[^a-z]/g,"");props.topology=TOPOLOGY.find(([k])=>k.toLowerCase()===s||k.toLowerCase().replace("daisychain","daisy")===s)?.[0];if(!props.topology)return notMapped("The source routing topology is unrecognised.");}
    if(type==="matchedLengths"){props.withinPair=altiumBool(p.CHECKNETSINDIFFPAIR||p.CHECKDIFFPAIRS)===true;props.pairTolerance=props.tolerance;}
    if(type==="supplyNets"){
      if(!["net","netclass","all"].includes(sourceSelector(scope)?.kind))return notMapped("The supply expression needs information beyond net membership.");
      if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(p.VOLTAGE||"")||!Number.isFinite(Number(p.VOLTAGE)))return notMapped("The record has no finite supply voltage.");
      props.voltage=Number(p.VOLTAGE);
    }
    if(type==="acuteAngle"){
      const raw=p.MINIMUMANGLE??p.MINANGLE??p.ANGLE;
      const m=/^\s*(\d+(?:\.\d*)?)\s*(?:°|deg(?:rees?)?)?\s*$/i.exec(raw||"");
      const n=m?Number(m[1]):NaN;
      if(!Number.isFinite(n)||n<1||n>179)return notMapped("The source minimum angle is missing or outside 1–179°.");
      props.minAngle=Math.round(n);
      if(Math.abs(n-props.minAngle)>1e-6)warnings.push("Minimum angle "+n+"° was rounded to "+props.minAngle+"°.");
    }
    if(type==="viasUnderSmd"){
      const raw=p.ALLOWVIASUNDERSMD??p.ALLOWED??p.ALLOW;
      if(raw==null)return notMapped("The source vias-under-SMD permission is missing.");
      props.allowed=altiumBool(raw);
      if(props.allowed==null)return notMapped("The source vias-under-SMD permission is unrecognised.");
      const filled=p.ALLOWFILLEDVIAS!=null?altiumBool(p.ALLOWFILLEDVIAS):p.ALLOWFILLED!=null?altiumBool(p.ALLOWFILLED):null;
      if((p.ALLOWFILLEDVIAS!=null||p.ALLOWFILLED!=null)&&filled==null)return notMapped("The source filled-via permission is unrecognised.");
      props.allowFilled=filled??false;
    }
    const name=String(row.name||t.altium).trim().slice(0,128)||t.altium,r=make(type,name,props);
    try{checkRule(r,new Set(),new Set());}catch(e){return notMapped(e.message);}
    return {rule:r,reason:null,priority:Number(row.priority)||0,...(warnings.length?{warning:warnings.join(" ")}:null)};
  }
  function fromAltium(line,board){
    if(!globalThis.WaffleAltiumRules)return notMapped("Altium rule support is unavailable.");
    return convertAltium(WaffleAltiumRules.describe(line),board);
  }
  // The vendor uses one bitset entry per kind, independently of each rule's Enabled flag.
  function sourceCheckSelection(board){
    const source=board?.sourceRuleChecks,lines=board?.sourceRules;
    if(board?.sourceRulesReplaced||!lines?.length||source?.kinds?.length!==lines.length||!Array.isArray(source.batch)||!Array.isArray(source.online))return null;
    const types=new Map(ORDER.map(t=>[TYPES[t].altium.toLowerCase(),t]));
    types.set("netantennae","netAntennae");
    const byType=new Map();
    for(const [index,line] of lines.entries()){
      const type=types.get(WaffleAltiumRules.describe(line).kind.toLowerCase());
      if(type)byType.set(type,source.kinds[index]);
    }
    const omitted=mode=>[...byType].filter(([,id])=>!source[mode].includes(id)).map(([type])=>type).sort();
    return {batch:omitted("batch"),online:omitted("online")};
  }
  // Keep the original record order for display and for ties. A lower-priority fallback must not
  // acquire a higher-priority source-only rule's domain when converting the rule book.
  function sourceConversions(sources,board){
    const layers=sourceLayerMap(board),selection=sources===board?.sourceRules&&!board?.sourceRulesReplaced?board?.sourceRuleChecks:null;
    const rows=(sources||[]).map((line,index)=>{
      const row=WaffleAltiumRules.describe(line);
      const translated=[1,2].map(side=>altiumScope(altiumRuleScope(row,side),layers));
      const scopeDiagnostics=translated.flatMap((result,i)=>result.diagnostics.map(d=>({...d,side:i+1})));
      const id=selection?.kinds[index],checks=id!=null?{kindId:id,batch:selection.batch.includes(id),online:selection.online.includes(id)}:null;
      return {index,line,name:row.name,kind:row.kind,first:row.first,second:row.second,enabled:row.enabled,netScope:row.fields.NETSCOPE,
        checks,scopeDiagnostics,...convertAltium(row,board,layers,translated),priority:Number(row.priority)||0};
    });
    // A source rule on a known-absent class or physical layer cannot shadow the fallback.
    const classNames=new Set((board?.sourceClasses||[]).map(l=>/(?:^|\|)NAME=([^|]*)/i.exec(String(l))?.[1]?.trim().toLowerCase()).filter(Boolean));
    function inertReason(r){
      for(const scope of [r.first,r.second]){
        const m=/^\s*\(?\s*(In(?:Pad|Component|Net|Polygon|Layer|DifferentialPair|xSignal)Class|OnLayer)\s*\(\s*'((?:[^']|'')+)'\s*\)\s*\)?\s*$/i.exec(scope);
        if(!m)continue;
        const name=m[2].replace(/''/g,"'").trim();
        if(/^OnLayer$/i.test(m[1])){
          const key=altiumLayer(name);
          if(key&&layers&&own(layers,key)&&layers[key]===null)return "Its scope names a layer this board does not have, so it applies to nothing.";
        }else if(Array.isArray(board?.sourceClasses)&&!/^all\b/i.test(name)&&!classNames.has(name.toLowerCase())){
          return "Its scope names a class this board does not have, so it applies to nothing.";
        }
      }
      return null;
    }
    const blockers=new Map();
    for(const r of [...rows].sort((a,b)=>a.priority-b.priority)){
      if(!r.enabled)continue;
      const inactive=!r.rule&&inertReason(r);
      if(inactive){r.reason=(r.reason?r.reason+" ":"")+inactive;continue;}
      const key=r.kind.toLowerCase(),group=blockers.get(key);
      if(r.rule&&group){
        const selector=sourceSelector(r.rule.scope),net=!r.rule.scope2&&selector?.kind==="net"?selector.value.toLowerCase():null;
        const conflict=group.general||(net==null?group.first:group.nets.get(net));
        if(conflict){r.rule=null;r.reason="Higher-priority source rule "+conflict.name+" can apply to the same objects.";continue;}
      }
      if(!r.rule&&!(key==="clearance"&&/^(?:SameNet|SameNetOnly)$/i.test(r.netScope||""))){
        const g=group||{general:null,nets:new Map(),first:r};
        const net=/^InNet\s*\(\s*'((?:[^']|'')+)'\s*\)$/i.exec(r.first);
        if(net&&!g.general&&/^all$/i.test(r.second||"All")&&key!=="clearance"&&key!=="shortcircuit")g.nets.set(net[1].replace(/''/g,"'").toLowerCase(),r);
        else g.general??=r;
        blockers.set(key,g);
      }
    }
    return rows;
  }
  function reportRows(rows){
    return rows.map(({index,name,kind,first,second,enabled,priority,line,rule,reason,warning,scopeDiagnostics,checks})=>({
      record:index+1,name,kind,scope:first,scope2:second,enabled,priority,status:rule?(warning?"partial":"supported"):"source-only",
      ...(reason||warning?{reason:reason||warning,text:line}:{}),...(scopeDiagnostics.length?{scopeDiagnostics}:{}),...(checks?{checks}:{})
    }));
  }
  const sourceReport=(sources,board)=>reportRows(sourceConversions(sources,board));
  function replaceWithSource(set,sources,board){
    const rows=sourceConversions(sources,board),converted=rows.filter(x=>x.rule),types=new Set(converted.map(x=>x.rule.type)),origins=new Map(),priorities=new Map();
    set.list=set.list.filter(r=>!types.has(r.type));
    const taken=new Set(set.list.map(r=>r.name.toLowerCase()));
    converted.sort((a,b)=>a.priority-b.priority).forEach(x=>{
      const base=x.rule.name.trim().slice(0,120)||"Rule";let name=base,n=1;while(taken.has(name.toLowerCase()))name=base+"_"+(n++);
      x.rule.name=name;taken.add(name.toLowerCase());x.rule.priority=(priorities.get(x.rule.type)||0)+1;priorities.set(x.rule.type,x.rule.priority);
      set.list.push(x.rule);origins.set(x.rule.id,x.index+1);
    });
    return {set,origins,report:reportRows(rows),converted:converted.length,total:rows.length,types:types.size};
  }
  // Accepting the complete original rule set preserves previously unedited source copper.
  // Both Messages and the Rules editor perform this within the same native undo step.
  function adoptSourcePours(doc,project,defs,commit,options){
    globalThis.WaffleSignals?.attach?.(project);
    const P=globalThis.WafflePolygonPour;
    if(defs&&P)return P.adoptRuleTransition(doc,defs,{project,...options},commit);
    commit();
    return {kept:0,repoured:0};
  }
  const legacyCandidate={trackWidth:["width","min"],viaDrill:["viaStyle","holeMin"],clearance:["clearance","gap"]};

  // ---------------------------------------------------------------- editor dialog
  function el(tag,text,cls){ return WaffleNavCommon.el(tag, text, cls); }
  function button(text,click,cls){const b=el("button",text,cls);if(cls!=="ui-segment")b.classList.add("ui-button");b.type="button";b.onclick=click;return b;}
  function initialUnit(ctx){
    const u=typeof ctx?.units==="function"?ctx.units():ctx?.units??ctx?.project?.units;
    if(u==="mil"||u==="mm")return u;
    try{const s=localStorage.getItem("atrium.rules.units");if(s==="mil"||s==="mm")return s;}catch{/* storage unavailable */}
    return "mm";
  }
  function rememberUnit(u){try{localStorage.setItem("atrium.rules.units",u);}catch{/* storage unavailable */}}
  function unitToggle(get,set){
    const box=el("div",null,"rules-units ui-segmented");box.setAttribute("role","group");box.setAttribute("aria-label","Display units");
    const buttons=["mm","mil"].map(u=>button(u,()=>{set(u);paint();},"ui-segment"));
    function paint(){buttons.forEach(b=>b.setAttribute("aria-pressed",String(b.textContent===get())));}
    box.append(...buttons);paint();return {node:box,paint};
  }
  function field(label,control,note){
    const l=el("label",null,"rules-field");control.classList.add(control.type==="checkbox"?"ui-checkbox":"ui-field");l.append(el("span",label,"rules-field-label"),control);
    if(note)l.append(el("small",note,"rules-note"));return l;
  }
  function boardLayers(doc){
    const s=new Set(["Top","Bottom"]);
    try{
      for(const n of globalThis.WaffleStackup?.copperLayers?.(doc)||[])if(copperIndex(n)!=null)s.add(n);
    }catch{/* the stackup module is optional */}
    for(const i of doc.items){for(const l of [i.layer,i.fromLayer,i.toLayer])if(copperIndex(l)!=null)s.add(l);}
    return [...s].sort((a,b)=>copperIndex(a)-copperIndex(b));
  }
  const keyOf=s=>s.kind+":"+(s.category||s.type||s.id||s.what||"");

  // "Rules for this…" (context-menu.js): the next open() shows the rules that apply to this object first.
  let nextSubject=null,openEditor=null;
  function rulesFor(subject){nextSubject=subject&&typeof subject==="object"?subject:null;}
  // The Rules and Constraints Editor: non-modal, from the schematic or the layout (the project's board), one
  // at a time. With project rules (project-rules.js) it edits the project's rule book: this board's rules,
  // their severity and boards, and the schematic (ERC) rules; Signals and Tags are the signal model's.
  function open(ctx) {
    const lazy=globalThis.WaffleLazy;
    if(!globalThis.WaffleQuery && lazy?.modules?.().includes("WaffleQuery"))return lazy.need("WaffleQuery").then(()=>open(ctx),e=>ctx.info?.(e.message));
    if(!globalThis.WaffleUIKit && lazy)return lazy.need("WaffleUIKit").then(()=>open(ctx),e=>ctx.info?.(e.message));
    const K=globalThis.WaffleUIKit;
    const {project}=ctx,D=globalThis.WaffleAltiumRules,emptySources=[],P=globalThis.WaffleProjectRules,E=globalThis.WaffleERC;
    const subject=nextSubject;nextSubject=null;
    const doc=ctx.doc?.kind==="pcb"?ctx.doc:project?.documents?.find(x=>x.kind==="pcb");
    if(!doc){if(E?.options)return E.options(ctx);ctx.info?.("Rules apply to a board layout; this project has none yet.");return null;}
    const V=globalThis.WaffleDocViews;
    if(openEditor){
      if(openEditor.open)openEditor.close();
      // The native close event is queued. Release the old view before mounting its replacement.
      V?.close("rules");
    }
    const allBoards=project.documents.filter(x=>x.kind==="pcb");
    const book=P?P.book(project):null,extras=new Map();
    if(book)for(const r of book.list)if(!P.isErc(r.type)&&r.where!=="schematic"&&P.appliesToBoard(r,doc.id)){const x={};for(const k of ["severity","where","boards","exceptBoards","origin"])if(r[k]!==undefined)x[k]=JSON.parse(JSON.stringify(r[k]));extras.set(r.id,x);}
    const copyRules=rules=>JSON.parse(JSON.stringify(rules));
    let ercWork=book?copyRules(book.list.filter(r=>P.isErc(r.type)&&r.type!==P.CALCULATION)):[];
    const calcRules=book?copyRules(book.list.filter(r=>r.type===P.CALCULATION)):[],calcDefaults={...book?.calculationTolerances};
    let calcBase=copyRules(calcRules),calcDefaultsBase={...calcDefaults},calcLoading=null;
    let extrasBase=JSON.stringify([...extras]),ercBase=JSON.stringify(ercWork),sourceAdoption=null;
    let working=migrate(stored(doc,project)),baseline=JSON.stringify(working),savedWorking=baseline;
    const readCheckSel=src=>({
      batch:new Set(Array.isArray(src?.batch)?src.batch:[]),
      online:new Set(Array.isArray(src?.online)?src.online:[])
    });
    const normalizeCheckSel=s=>{
      const batch=[...s.batch].sort(cmp),online=[...s.online].sort(cmp);
      return batch.length||online.length?{batch,online}:null;
    };
    let checkSel=readCheckSel(doc.ruleCheckSelection),checkSelBase=JSON.stringify(normalizeCheckSel(checkSel));
    const isBatchExcluded=t=>checkSel.batch.has(t);
    const isOnlineExcluded=t=>!BATCH_ONLY.has(t)&&checkSel.online.has(t);
    const excludedCheckCount=()=>{let n=0;for(const t of ALL_CHECK_TYPES)if(isBatchExcluded(t)||isOnlineExcluded(t))n++;return n;};
    const fieldDrafts=new Map(),scopeControllers=[];
    const disposeScopes=()=>{while(scopeControllers.length){try{scopeControllers.pop()?.dispose?.();}catch{}}};
    // Rules a newer Waffle wrote (setAside): shown read-only, written back unchanged on save (compat.js).
    const newer=(project?.atriumCompat?.rules?.[""]?.rules||[]).map(([,r])=>r).filter(r=>plain(r)&&!P?.isErc(r.type)&&(!P||P.appliesToBoard(r,doc.id)));
    const sourceView=()=>{const s=P?.sourceDocument(doc)||doc;return doc.sourceRuleLayers&&s!==doc?Object.assign(Object.create(s),{sourceRuleLayers:doc.sourceRuleLayers}):s;};
    const editorProject=globalThis.WaffleNavHost?.project?.()===project?()=>globalThis.WaffleNavHost.project():null;
    let openedSources=sourceView().sourceRules||emptySources, sources=openedSources, pickedRuleFile;
    let unit=initialUnit(ctx),sel=subject?{kind:"for"}:{kind:"root"},sourceQuery="";
    const components=[...new Set(doc.items.filter(i=>i.kind==="part"&&i.ref).map(i=>i.ref))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
    const componentClassNames=globalThis.WaffleComponentClasses?[...WaffleComponentClasses.map(doc,project).keys()].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})):[];
    // Signal and tag names for the Signal and Tag scopes (signals.js; the legacy model without a store).
    const signalNames=(()=>{try{const M=globalThis.WaffleSignals?.model(project,doc);if(!M)return {signals:[],tags:[]};const tags=new Set([...(M.store.tags||[]).map(t=>t.name)]);for(const s of M.signals)for(const t of s.tags)tags.add(t);
      return {signals:M.signals.map(s=>s.name).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})),tags:[...tags].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}))};}catch{return {signals:[],tags:[]};}})();
    const collapsed=new Set(),baseNets=boardNets(doc,null),copperLayers=boardLayers(doc),otherLayers=["Silk","Bottom silk","Top mask","Bottom mask","Top paste","Bottom paste"];
    const d=el("dialog",null,"ui-dialog work-dialog rules-editor rules-window");d.setAttribute("aria-label","Rules and constraints");openEditor=d;
    const units=unitToggle(()=>unit,u=>{unit=u;rememberUnit(u);paintPane();});
    const act=a=>globalThis.WaffleNavHost?.act?.(a);
    // The tab names the editor and closes it: the head holds the other windows' Open menu and the units.
    const head=K.toolbar(["->",K.menuButton("Open",[{label:"Constraint manager…",run:()=>act("constraints")},{label:"Rule sets…",run:()=>act("rule-sets")},
      {label:"Signals panel",run:()=>act("signals-panel")}]),units.node],{label:"Rules and constraints"});
    head.classList.add("rules-head");
    const body=el("div",null,"rules-body ui-dialog-body"),nav=el("div",null,"rules-nav"),tree=el("div",null,"rules-tree"),pane=el("section",null,"rules-pane");
    const treeSearch=el("input",null,"ui-field");treeSearch.type="search";treeSearch.placeholder="Filter rules…";treeSearch.setAttribute("aria-label","Filter rules");
    let treeQuery="";
    const treeFindWrap=el("div",null,"rules-tree-find");
    const searchBox=globalThis.WaffleUI?.searchField?globalThis.WaffleUI.searchField(treeSearch,{cls:"rules-tree-search",type:true}):treeSearch;
    treeFindWrap.append(searchBox);
    tree.setAttribute("role","tree");tree.setAttribute("aria-label","Design rules");
    nav.append(treeFindWrap,tree);
    const splitter=el("div",null,"ui-splitter rules-splitter");
    splitter.setAttribute("role","separator");splitter.setAttribute("aria-orientation","vertical");splitter.setAttribute("aria-label","Resize rules tree");splitter.tabIndex=0;
    const DEFAULT_TREE_W=224;
    const maxTreeW=()=>Math.min(460,Math.max(180,Math.round((body.clientWidth||880)*0.45)));
    const clampTreeW=w=>Math.round(Math.max(180,Math.min(maxTreeW(),w)));
    let treeW=DEFAULT_TREE_W;
    try{const saved=Number(localStorage.getItem("atrium.rules.treeWidth"));if(Number.isFinite(saved)&&saved>=180)treeW=clampTreeW(saved);}catch{/* storage unavailable */}
    const applyTreeW=w=>{treeW=clampTreeW(w);body.style.setProperty("--rules-tree-w",treeW+"px");splitter.setAttribute("aria-valuemin","180");splitter.setAttribute("aria-valuemax",String(maxTreeW()));splitter.setAttribute("aria-valuenow",String(treeW));};
    applyTreeW(treeW);
    splitter.addEventListener("pointerdown",e=>{
      if(e.button!==0)return;
      e.preventDefault();splitter.classList.add("is-dragging");
      const startX=e.clientX,startW=nav.getBoundingClientRect().width||treeW;
      globalThis.WafflePointerDrag?.follow(splitter,e,{
        move:ev=>applyTreeW(startW+(ev.clientX-startX)),
        end:()=>{splitter.classList.remove("is-dragging");try{localStorage.setItem("atrium.rules.treeWidth",String(treeW));}catch{}}
      });
    });
    splitter.addEventListener("dblclick",()=>{applyTreeW(DEFAULT_TREE_W);try{localStorage.setItem("atrium.rules.treeWidth",String(DEFAULT_TREE_W));}catch{}});
    splitter.addEventListener("keydown",e=>{
      const step=e.shiftKey?32:16;
      if(e.key==="ArrowLeft"){e.preventDefault();applyTreeW(treeW-step);}
      else if(e.key==="ArrowRight"){e.preventDefault();applyTreeW(treeW+step);}
      else if(e.key==="Home"){e.preventDefault();applyTreeW(180);}
      else if(e.key==="End"){e.preventDefault();applyTreeW(maxTreeW());}
      else return;
      try{localStorage.setItem("atrium.rules.treeWidth",String(treeW));}catch{}
    });
    body.append(nav,splitter,pane);
    // The footer's status: the rule count or a message (role status), and a standing alert region, empty until an
    // error, as main's alert line was (a region that exists before its text is announced; one that changes role is not).
    const line=K.statusLine(""),lineText=line.querySelector(".ui-status-text"),alert=K.statusLine("",{tone:"danger"}),alertText=alert.querySelector(".ui-status-text");
    alert.setAttribute("role","alert");
    let said="",failed="";
    const paintStatus=()=>{lineText.textContent=line.title=failed?"":said||working.list.length+" rule"+(working.list.length===1?"":"s");alertText.textContent=alert.title=failed;};
    const status={get textContent(){return said;},set textContent(t){said=t||"";paintStatus();}};
    const feedback={get textContent(){return failed;},set textContent(t){failed=t||"";paintStatus();}};
    const report=e=>{feedback.textContent=e?.message||String(e||"");};
    const safe=fn=>async(...a)=>{try{feedback.textContent="";await fn(...a);}catch(e){report(e);}};
    const rulesOf=type=>working.list.filter(r=>r.type===type).sort((a,b)=>a.priority-b.priority);
    const byId=id=>working.list.find(r=>r.id===id);
    // Scopes that match no object on this board (rule id -> ["scope" | "scope2"]), recomputed
    // when a scope or class changes. The board geometry is read once, on first need.
    let coverageGeo=null,coverageKey=null,coverageMap=new Map(),coverageRevision=ctx.revision?.();
    function invalidateCoverage(){
      const rev=ctx.revision?.();
      if(rev!==coverageRevision){coverageGeo=null;coverageKey=null;coverageRevision=rev;}
    }
    function coverage(){
      invalidateCoverage();
      const scopes=globalThis.WaffleDesignQueryRecord;
      if(!working.list.some(r=>!scopes.isAll(r.scope)||r.scope2&&!scopes.isAll(r.scope2)))return coverageMap=new Map();
      const key=JSON.stringify([working.list.map(r=>[r.id,r.scope,r.scope2]),working.netClasses,working.diffPairs,working.diffPairClasses]);
      if(key===coverageKey)return coverageMap;
      const m=new Map();
      try{
        const defs=ctx.defs||new Map();coverageGeo??=extract(doc,defs);
        for(const e of emptyScopes(doc,defs,compile(working,{doc,project,explicit:true}),coverageGeo)){if(!m.has(e.id))m.set(e.id,[]);m.get(e.id).push(e.which);}
      }catch{/* a scope still being typed: report nothing until it is valid */}
      coverageKey=key;return coverageMap=m;
    }
    const emptyText=(r,which)=>{
      const q=w=>scopeQuery(r[w]),both=which.length>1;
      return (both?"Neither scope ("+q("scope")+", "+q("scope2")+") matches":"The "+(TYPES[r.type].two?(which[0]==="scope2"?"second ":"first "):"")+"scope "+q(which[0])+" matches")+" no objects on "+(doc.name||"this board")+", so this rule checks nothing.";
    };
    const netList=()=>{const s=new Set(baseNets);for(const p of working.diffPairs||[]){s.add(p.positive);s.add(p.negative);}for(const m of Object.values(working.netClasses||{}))m.forEach(n=>s.add(n));return [...s].sort(cmp);};
    function uniqueName(base,taken=[...working.list,...newer].map(r=>String(r.name))){
      const names=new Set(taken.map(n=>n.toLowerCase()));base=base.trim().slice(0,120)||"Rule";let name=base,n=1;
      while(names.has(name.toLowerCase()))name=base+"_"+(n++);return name;
    }
    const place=(r,position)=>placeRule(working.list,r,position);
    function select(s,focus){
      sel=s;feedback.textContent="";paintTree();paintPane();
      if(focus)[...tree.querySelectorAll(".rules-node")].find(row=>row.dataset.key===keyOf(s))?.focus();
    }

    // Tree of categories, rule types and rules, then definitions and source rules.
    function paintTree(){
      tree.replaceChildren();
      const q=treeQuery.trim().toLowerCase();
      const matches=t=>!q||String(t||"").toLowerCase().includes(q);
      const add=(label,s,level,opts={})=>{
        const row=el("div",null,"rules-node ui-row ui-tree-row"+(opts.muted?" is-muted":"")),key=keyOf(s),selected=key===keyOf(sel);
        row.setAttribute("role","treeitem");row.setAttribute("aria-level",String(level));row.setAttribute("aria-selected",String(selected));
        row.dataset.key=key;row.dataset.level=String(level);row.style.setProperty("--ui-depth",String(level-1));row.tabIndex=selected?0:-1;
        const twisty=el("span",null,"ui-disclosure rules-twisty");twisty.setAttribute("aria-hidden","true");
        if(opts.expandable){row.setAttribute("aria-expanded",String(!collapsed.has(key)||!!q));twisty.onclick=e=>{e.stopPropagation();toggle(key);};}
        const text=el("span",null,"ui-row-text");text.append(el("span",label,"ui-row-title rules-node-label"));row.append(twisty,text);
        const meta=el("span",null,"ui-row-meta");
        if(opts.warn){const w=K.count("!",{tone:"warning",label:"Warning: "+opts.warn});w.classList.add("rules-node-warn");w.title=opts.warn;meta.append(w);}
        if(opts.count)meta.append(K.count(opts.count));
        if(meta.childNodes.length)row.append(meta);
        row._sel=s;row.onclick=()=>select(s,true);tree.append(row);
      };
      if(subject&&matches("Rules for this…"))add("Rules for this…",{kind:"for"},1);
      if(!q||matches("Design rules"))add("Design rules",{kind:"root"},1,{count:working.list.length});
      if(!q||matches("Rule hints"))add("Rule hints",{kind:"hints"},2);
      const excludedCount=excludedCheckCount();
      if(!q||matches("Check selection"))add("Check selection",{kind:"checks"},2,excludedCount?{count:excludedCount}:{});
      for(const category of CATEGORIES){
        const catTypes=ORDER.filter(t=>TYPES[t].category===category);
        const catMatch=matches(category);
        const visibleTypes=q&&!catMatch?catTypes.filter(t=>matches(TYPES[t].title)||rulesOf(t).some(r=>matches(r.name))):catTypes;
        if(q&&!catMatch&&!visibleTypes.length)continue;
        const s={kind:"category",category};add(sentence(category),s,2,{expandable:true});if(collapsed.has(keyOf(s))&&!q)continue;
        for(const type of visibleTypes){
          const rs=rulesOf(type),ts={kind:"type",type};
          const typeMatch=catMatch||matches(TYPES[type].title);
          const shownRules=q&&!typeMatch?rs.filter(r=>matches(r.name)):rs;
          add(sentence(TYPES[type].title),ts,3,{expandable:shownRules.length>0,count:rs.length});
          if(!collapsed.has(keyOf(ts))||q){const cov=coverage();for(const r of shownRules)add(r.name+(working.ruleSets&&r.set?" · "+r.set:""),{kind:"rule",id:r.id},4,{muted:!ruleActive(working,r),warn:cov.has(r.id)?emptyText(r,cov.get(r.id)):null});}
        }
      }
      // Net classes, differential pairs and their classes are signals and tags (signals.js), edited there.
      if(!q||matches("Signals and tags"))add("Signals and tags",{kind:"signals"},1);
      if(E&&(!q||matches("Schematic")))add("Schematic",{kind:"schematic"},1,{count:ercWork.length});
      if(project.documents.some(d=>d.kind==="schematic")&&(!q||matches("Calculations"))){
        const calc={kind:"calculations"};
        add("Calculations",calc,1,{expandable:calcRules.length>0,count:calcRules.length});
        if(!collapsed.has(keyOf(calc))||q)for(const sheet of project.documents){
          const count=calcRules.filter(r=>r.origin.sheet===sheet.id).length;
          if(count)add(sheet.name,{kind:"calculation-sheet",id:sheet.id},2,{count});
        }
      }
      if(!q||matches("Altium source rules"))add("Altium source rules",{kind:"sources"},1,{count:sources.length});
      if(newer.length&&(!q||matches("From a newer version")))add("From a newer version",{kind:"newer"},1,{count:newer.length,muted:true});
      const matchCount=q?tree.children.length:0;
      searchBox.setCount?.(q?String(matchCount):"");
      if(q&&!tree.children.length){
        const empty=el("div",null,"ui-empty");
        empty.append(el("p","No rules match \""+treeQuery.trim()+"\"."));
        tree.append(empty);
      }
    }
    treeSearch.oninput=()=>{treeQuery=treeSearch.value;paintTree();};
    function toggle(key){if(collapsed.has(key))collapsed.delete(key);else collapsed.add(key);paintTree();[...tree.querySelectorAll(".rules-node")].find(r=>r.dataset.key===key)?.focus();}
    tree.onkeydown=e=>{
      const rows=[...tree.querySelectorAll(".rules-node")],i=rows.indexOf(document.activeElement);if(i<0)return;
      const row=rows[i],go=n=>{if(rows[n]){e.preventDefault();select(rows[n]._sel,true);}};
      if(e.key==="ArrowDown")go(i+1);else if(e.key==="ArrowUp")go(i-1);else if(e.key==="Home")go(0);else if(e.key==="End")go(rows.length-1);
      else if(e.key==="ArrowRight"&&row.hasAttribute("aria-expanded")){
        if(row.getAttribute("aria-expanded")==="false"){e.preventDefault();toggle(row.dataset.key);}
        else if(Number(rows[i+1]?.dataset.level)>Number(row.dataset.level))go(i+1);
      }
      else if(e.key==="ArrowLeft"){
        e.preventDefault();
        if(row.getAttribute("aria-expanded")==="true")toggle(row.dataset.key);
        else{const level=Number(row.dataset.level);for(let n=i-1;n>=0;n--)if(Number(rows[n].dataset.level)<level){select(rows[n]._sel,true);break;}}
      }
      else if(e.key==="Enter"||e.key===" "){e.preventDefault();select(row._sel,true);}
    };

    function paintPane(){
      disposeScopes();
      pane.replaceChildren();units.paint();
      paintStatus();
      if(sel.kind==="rule"&&!byId(sel.id))sel={kind:"root"};
      if(sel.kind==="root")return summaryView(working.list,"Design rules","Every rule on this board by category and priority. Select a rule to edit it.");
      if(sel.kind==="hints")return hintView();
      if(sel.kind==="checks")return checksView();
      if(sel.kind==="category")return summaryView(working.list.filter(r=>TYPES[r.type].category===sel.category),sentence(sel.category));
      if(sel.kind==="type")return typeView(sel.type);
      if(sel.kind==="rule")return ruleView(byId(sel.id));
      if(sel.kind==="signals")return signalsView();
      if(sel.kind==="schematic")return schematicView();
      if(sel.kind==="calculations"||sel.kind==="calculation-sheet")return calculationView();
      if(sel.kind==="for")return forView();
      if(sel.kind==="newer")return newerView();
      sourcesView();
    }
    function ruleTable(rules,{type,order}={}){
      const table=el("table",null,"ui-table rules-table rules-list"),thead=el("thead"),hr=el("tr"),tbody=el("tbody");
      for(const [h,cls] of [["Name","rules-name-col"],["Priority","is-number rules-priority-col"],["Enabled","rules-col-center rules-enabled-col"],...(type?[["Type","rules-type-col"]]:[]),["Scope","rules-scope-col"],["Attributes","rules-attr-col"],...(order?[["Order","rules-order-col"]]:[])]){
        const th=el("th",h);if(cls)th.className=cls;hr.append(th);
      }
      thead.append(hr);table.append(thead,tbody);
      for(const r of rules.slice().sort((a,b)=>ORDER.indexOf(a.type)-ORDER.indexOf(b.type)||a.priority-b.priority)){
        const tr=el("tr",null,r.enabled?"":"is-muted"),cell=(...n)=>{const td=el("td");td.append(...n);tr.append(td);return td;};
        const nameCell=cell(button(r.name,()=>select({kind:"rule",id:r.id}),"rules-link"));
        nameCell.className="rules-name-col";
        const prioCell=cell(String(r.priority));
        prioCell.className="is-number rules-priority-col";
        const on=el("input");on.type="checkbox";on.checked=r.enabled;on.setAttribute("aria-label","Enable "+r.name);
        on.onchange=()=>{r.enabled=on.checked;tr.classList.toggle("is-muted",!r.enabled);paintTree();};
        const enCell=cell(on);
        enCell.className="rules-col-center";
        if(type)cell(sentence(TYPES[r.type].title));
        const first=scopeQuery(r.scope),scopeCell=cell(/^[a-z]+$/.test(first)?first[0].toUpperCase()+first.slice(1):first);
        if(r.scope2)scopeCell.append(" ↔ "+scopeQuery(r.scope2));
        scopeCell.className="rules-scope-col";
        const cov=coverage().get(r.id);if(cov){const w=el("span","Matches nothing","rules-scope-flag");w.title=emptyText(r,cov);scopeCell.append(" ",w);}
        const attrs=constraintLabel(r,unit),attrCell=cell(attrs);
        attrCell.className="rules-attr-col";attrCell.title=attrs;
        if(order){
          const up=button("▲",()=>move(r,-1),"rules-icon"),down=button("▼",()=>move(r,1),"rules-icon");
          up.setAttribute("aria-label","Increase priority of "+r.name);down.setAttribute("aria-label","Decrease priority of "+r.name);
          up.disabled=r.priority===1;down.disabled=r.priority===rulesOf(r.type).length;cell(up,down);
        }
        tbody.append(tr);
      }
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);return wrap;
    }
    function hintView(){
      pane.append(el("h3","Rule hints"),el("p","Scope, priority and limit checks for the enabled rules on "+doc.name+". Select a rule to inspect its settings.","rules-help"));
      const L=globalThis.WaffleRuleLint;
      if(!L){
        const loading=el("p","Checking rules…","rules-help");pane.append(loading);
        globalThis.WaffleLazy.need("WaffleRuleLint").then(()=>{if(loading.isConnected)paintPane();},report);return;
      }
      invalidateCoverage();
      const set={...working,list:working.list.filter(r=>extras.get(r.id)?.severity!=="off")};
      const {hints,limited}=L.analyze(set,{board:doc,project,defs:ctx.defs,geometry:coverageGeo});
      if(!hints.length)pane.append(el("p","No rule hints found.","rules-help"));
      const list=el("ul",null,"rules-hints");
      for(const hint of hints){
        const li=el("li"),title=el("strong",hint.title);
        li.append(title,button(byId(hint.rule).name,()=>select({kind:"rule",id:hint.rule},true),"rules-link"),el("p",hint.explanation));
        list.append(li);
      }
      if(hints.length)pane.append(list);
      if(limited)pane.append(el("p","Some scope checks reached the analysis limit. Their coverage is undetermined.","rules-help"));
    }
    function newerView(){
      pane.append(el("h3","From a newer version"),el("p","A newer Waffle wrote these rules. This version doesn't check them and can't edit them; they are kept unchanged when you save.","rules-help"));
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),head=el("thead");
      for(const h of ["Name","Type","Enabled","Priority"])hr.append(el("th",h));head.append(hr);table.append(head,tbody);
      for(const r of newer){const tr=el("tr",null,"is-muted");for(const v of [r.name,r.type,r.enabled===false?"No":"Yes",r.priority])tr.append(el("td",v==null?"":String(v)));tbody.append(tr);}
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);pane.append(wrap);
    }
    function summaryView(rules,heading,help){
      pane.append(el("h3",heading));if(help)pane.append(el("p",help,"rules-help"));
      pane.append(rules.length?ruleTable(rules,{type:true}):el("p","No rules in this category.","rules-help"));
    }
    function checksView(){
      pane.append(el("h3","Check selection"),el("p","Choose which rule types run live while editing (Online) and during Run Design Rule Check (Batch). Active rules still govern interactive routing, polygon pours and Release pre-flight checks.","rules-help"));
      const tools=el("div",null,"rules-toolbar");
      const updateAll=fn=>{fn();paintTree();paintPane();};
      tools.append(
        button("Enable all",()=>updateAll(()=>{checkSel.batch.clear();checkSel.online.clear();})),
        button("Online: all",()=>updateAll(()=>{checkSel.online.clear();})),
        button("Online: none",()=>updateAll(()=>{for(const t of ALL_CHECK_TYPES)if(!BATCH_ONLY.has(t))checkSel.online.add(t);})),
        button("Batch: all",()=>updateAll(()=>{checkSel.batch.clear();})),
        button("Batch: none",()=>updateAll(()=>{for(const t of ALL_CHECK_TYPES)checkSel.batch.add(t);}))
      );
      pane.append(tools);
      const table=el("table",null,"ui-table rules-table rules-checks-table"),thead=el("thead"),hr=el("tr"),tbody=el("tbody");
      for(const [h,cls] of [["Check / Rule Type"],["Active Rules","rules-col-center"],["Online","rules-col-center"],["Batch","rules-col-center"]]){
        const th=el("th",h);if(cls)th.className=cls;hr.append(th);
      }
      thead.append(hr);table.append(thead,tbody);
      const courtyardOff=!optedIn("courtyard",{});
      const addRow=({type,title,help,builtin})=>{
        const batchOnly=BATCH_ONLY.has(type);
        const rowMuted=()=>isBatchExcluded(type)&&(batchOnly||isOnlineExcluded(type));
        const tr=el("tr",null,rowMuted()?"is-muted":"");
        const nameCell=el("td");
        if(builtin){
          const label=el("span",title);if(help)label.title=help;nameCell.append(label);
          if(type==="courtyard"&&courtyardOff){
            if(globalThis.WafflePrefs?.open||globalThis.WaffleLazy?.modules?.().includes("WafflePrefs")){
              const note=el("div",null,"rules-check-note");
              const prefBtn=button("Off in Preferences › Design Checks",safe(async()=>{
                const prefs=globalThis.WafflePrefs||await globalThis.WaffleLazy?.need?.("WafflePrefs");
                prefs?.open?.("checks");
              }));
              prefBtn.dataset.variant="quiet";prefBtn.dataset.size="sm";
              note.append(prefBtn);nameCell.append(note);
            }else{
              nameCell.append(el("span","Off in Preferences › Design Checks","rules-check-note"));
            }
          }
        }else{
          nameCell.append(button(title,()=>select({kind:"type",type},true),"rules-link"));
        }
        const activeCell=el("td",builtin?"Built-in":String(rulesOf(type).filter(r=>ruleActive(working,r)&&extras.get(r.id)?.severity!=="off").length),"rules-col-center rules-priority-col");
        const onlineCell=el("td",null,"rules-col-center");
        if(batchOnly){
          const box=el("label",null,"ui-checkbox-row rules-check-batch-only");
          const cb=el("input",null,"ui-checkbox");cb.type="checkbox";cb.disabled=true;cb.checked=false;
          cb.setAttribute("aria-label",title+" Online DRC (batch only)");
          box.title="Only checked during batch Design Rule Check.";
          box.append(cb,el("span","Batch only"));
          onlineCell.append(box);
        }else{
          const cb=el("input",null,"ui-checkbox");cb.type="checkbox";cb.checked=!checkSel.online.has(type);
          cb.setAttribute("aria-label",title+" Online DRC");
          cb.onchange=()=>{if(cb.checked)checkSel.online.delete(type);else checkSel.online.add(type);tr.classList.toggle("is-muted",rowMuted());paintTree();};
          onlineCell.append(cb);
        }
        const batchCell=el("td",null,"rules-col-center");
        const bcb=el("input",null,"ui-checkbox");bcb.type="checkbox";bcb.checked=!checkSel.batch.has(type);
        bcb.setAttribute("aria-label",title+" Batch DRC");
        bcb.onchange=()=>{if(bcb.checked)checkSel.batch.delete(type);else checkSel.batch.add(type);tr.classList.toggle("is-muted",rowMuted());paintTree();};
        batchCell.append(bcb);
        tr.append(nameCell,activeCell,onlineCell,batchCell);
        tbody.append(tr);
      };
      const addGroup=(heading,rows)=>{
        if(!rows.length)return;
        const gtr=el("tr",null,"rules-checks-group"),gtd=el("td",heading);gtd.colSpan=4;gtr.append(gtd);tbody.append(gtr);
        for(const r of rows)addRow(r);
      };
      for(const category of CATEGORIES){
        const rows=CHECKABLE_TYPES.filter(t=>TYPES[t].category===category).map(t=>({type:t,title:TYPES[t].title,builtin:false}));
        addGroup(category,rows);
      }
      addGroup("Built-in Checks",BUILTIN_CHECKS.map(c=>({...c,builtin:true})));
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);pane.append(wrap);
    }
    function typeView(type){
      const t=TYPES[type],rs=rulesOf(type),tools=el("div",null,"rules-toolbar");
      tools.append(button("New rule",()=>newRule(type)));
      pane.append(el("h3",t.title),el("p",t.help,"rules-help"));
      if(isCheckableType(type)){
        const modes=el("div",null,"rules-check-modes"),batchOnly=BATCH_ONLY.has(type);
        modes.setAttribute("role","group");modes.setAttribute("aria-label","Design rule check modes");
        const onlineRow=el("label",null,"ui-checkbox-row"),onlineCb=el("input",null,"ui-checkbox");
        onlineCb.type="checkbox";
        if(batchOnly){
          onlineCb.disabled=true;onlineCb.checked=false;
          onlineCb.setAttribute("aria-label",t.title+" Online DRC (batch only)");
          onlineRow.title="Only checked during batch Design Rule Check.";
          onlineRow.append(onlineCb,el("span","Online DRC (batch only)"));
        }else{
          onlineCb.checked=!checkSel.online.has(type);
          onlineCb.setAttribute("aria-label",t.title+" Online DRC");
          onlineCb.onchange=()=>{if(onlineCb.checked)checkSel.online.delete(type);else checkSel.online.add(type);paintTree();};
          onlineRow.append(onlineCb,el("span","Online DRC"));
        }
        const batchRow=el("label",null,"ui-checkbox-row"),batchCb=el("input",null,"ui-checkbox");
        batchCb.type="checkbox";batchCb.checked=!checkSel.batch.has(type);
        batchCb.setAttribute("aria-label",t.title+" Batch DRC");
        batchCb.onchange=()=>{if(batchCb.checked)checkSel.batch.delete(type);else checkSel.batch.add(type);paintTree();};
        batchRow.append(batchCb,el("span","Batch DRC"));
        modes.append(onlineRow,batchRow);
        pane.append(modes);
      }
      pane.append(tools);
      pane.append(rs.length?ruleTable(rs,{order:true}):el("p","No "+t.title+" rules. Nothing is checked for this rule type.","rules-help"));
    }
    function newRule(type){
      const r=make(type,uniqueName(TYPES[type].altium));place(r,1);
      select({kind:"rule",id:r.id});status.textContent=r.name+" added with the highest priority.";
    }
    function move(r,delta){
      const rs=rulesOf(r.type),i=rs.indexOf(r),j=i+delta;if(j<0||j>=rs.length)return;
      [rs[i].priority,rs[j].priority]=[rs[j].priority,rs[i].priority];paintTree();paintPane();
    }
    function ruleView(r){
      const t=TYPES[r.type],count=rulesOf(r.type).length,heading=el("h3",r.name),tools=el("div",null,"rules-toolbar");
      const dup=button("Duplicate",()=>{
        const copy=canonical(r);copy.id=newId();copy.name=uniqueName(r.name);place(copy,r.priority);
        select({kind:"rule",id:copy.id});status.textContent=copy.name+" added above "+r.name+".";
      });
      const del=button("Delete",()=>{
        working.list=working.list.filter(x=>x!==r);rulesOf(r.type).forEach((x,i)=>x.priority=i+1);
        select({kind:"type",type:r.type});status.textContent=r.name+" deleted. Close without saving to keep it.";
      });
      const up=button("Increase priority",()=>move(r,-1)),down=button("Decrease priority",()=>move(r,1));
      up.disabled=r.priority===1;down.disabled=r.priority===count;tools.append(dup,del,up,down);
      pane.append(heading,el("p",t.category+" › "+t.title+". "+t.help,"rules-help"),tools);
      if(isCheckableType(r.type)&&(isOnlineExcluded(r.type)||isBatchExcluded(r.type))){
        const onlineOff=isOnlineExcluded(r.type),batchOff=isBatchExcluded(r.type);
        const notice=el("div",null,"ui-notice rules-check-notice");notice.dataset.tone="warning";notice.setAttribute("role","status");
        const dot=el("span",null,"ui-dot");dot.setAttribute("aria-hidden","true");
        const msg=onlineOff&&batchOff?"Online and Batch DRC are off for "+t.title+" on this board."
          :onlineOff?"Online DRC is off for "+t.title+" on this board."
          :"Batch DRC is off for "+t.title+" on this board.";
        const actions=el("div",null,"ui-notice-actions"),jump=button("Check selection",()=>select({kind:"checks"},true));
        jump.dataset.variant="quiet";jump.dataset.size="sm";actions.append(jump);
        notice.append(dot,el("div",msg,"ui-notice-text"),actions);
        pane.append(notice);
      }
      const form=el("div",null,"rules-form"),name=el("input"),comment=el("input"),enabled=el("input");
      name.value=r.name;name.maxLength=128;name.setAttribute("aria-label","Rule name");
      name.onchange=()=>{
        const v=name.value.trim();
        if(!v){name.value=r.name;return report(Error("A rule needs a name."));}
        if(working.list.some(x=>x!==r&&x.name.toLowerCase()===v.toLowerCase())){name.value=r.name;return report(Error("Another rule is already named "+v+"."));}
        r.name=v;name.value=v;heading.textContent=v;feedback.textContent="";paintTree();
      };
      comment.value=r.comment||"";comment.maxLength=4000;comment.setAttribute("aria-label","Rule comment");comment.onchange=()=>{r.comment=comment.value;};
      enabled.type="checkbox";enabled.checked=r.enabled;enabled.setAttribute("aria-label","Rule enabled");enabled.onchange=()=>{r.enabled=enabled.checked;paintTree();};
      form.append(field("Name",name),field("Comment",comment),field("Enabled",enabled),
        ...(working.ruleSets?.length?[field("Rule set",(()=>{const s=el("select");s.setAttribute("aria-label","Rule set");for(const g of working.ruleSets)s.add(new Option(g.name+(g.enabled===false?" (disabled)":""),g.name));
          s.value=working.ruleSets.find(g=>g.name.toLowerCase()===ruleSetOf(r).toLowerCase())?.name||DEFAULT_RULE_SET;s.onchange=()=>{if(s.value.toLowerCase()==="default")delete r.set;else r.set=s.value;paintTree();};return s;})())]:[]),
        field("Priority",el("span",r.priority+" of "+count,"rules-value")),...v3Fields(r));
      pane.append(form);
      const scopes=t.two?[scopeEditor(r,"scope","Where the first object matches"),scopeEditor(r,"scope2","Where the second object matches")]:[scopeEditor(r,"scope","Where the object matches")];
      const warn=el("p",null,"ui-notice rules-scope-warning");warn.dataset.tone="warning";warn.setAttribute("role","status");warn.setAttribute("aria-live","polite");
      let soon=0;
      const refresh=()=>{const w=coverage().get(r.id);warn.hidden=!w;warn.textContent=w?emptyText(r,w):"";
        const node=[...tree.querySelectorAll(".rules-node")].find(n=>n.dataset.key===keyOf({kind:"rule",id:r.id}));if(node&&!!node.querySelector(".rules-node-warn")!==!!w)paintTree();};
      for(const fs of scopes){fs.addEventListener("change",()=>{clearTimeout(soon);soon=setTimeout(refresh,60);});fs.addEventListener("input",()=>{clearTimeout(soon);soon=setTimeout(refresh,250);});}
      pane.append(...scopes,warn);refresh();
      pane.append(constraintsEditor(r));
      if(r.type==="polygonConnect")pane.append(connectHelp(),currentsEditor());
    }
    function scopeEditor(r,key,legend){
      const fs=el("fieldset",null,"rules-scope"),kind=el("select"),value=el("select"),preview=el("code",scopeQuery(r[key]),"rules-query");
      fs.append(el("legend",legend));kind.setAttribute("aria-label",legend+": object kind");value.setAttribute("aria-label",legend+": value");
      const records=globalThis.WaffleDesignQueryRecord, selected=()=>records.toSelector(r[key]);
      for(const [k,label] of SCOPE_KINDS)kind.add(new Option(label,k));kind.value=selected()?.kind||"query";
      // "All Nets" and "All Components" are built-in classes, as in Altium.
      const builtin=(name,list)=>[name,...list.filter(n=>n.toLowerCase()!==name.toLowerCase())];
      const choices=k=>k==="net"?netList():k==="netclass"?builtin("All Nets",Object.keys(working.netClasses||{})):k==="diffpair"?(working.diffPairs||[]).map(p=>p.name):
        k==="diffpairclass"?builtin("All Differential Pairs",Object.keys(working.diffPairClasses||{})):k==="layer"?[...copperLayers,...otherLayers]:k==="component"?components:k==="componentclass"?builtin("All Components",componentClassNames):k==="signal"?signalNames.signals:k==="tag"?signalNames.tags:[];
      const empty={signal:"Declare a signal in the Signals panel first.",tag:"Tag a signal or net first.",componentclass:"Create a component class first (Design → Classes…).",component:"This board has no components.",net:"This board has no named nets.",netclass:"Create a net class under Net Classes first.",diffpair:"Define a differential pair under Differential Pairs first.",diffpairclass:"Create a differential pair class first."};
      function fill(){
        value.replaceChildren();const k=kind.value,list=choices(k),choice=selected(),current=choice?.kind===k?choice.value:undefined;value.hidden=k==="all"||!choice;
        if(current!=null&&!list.includes(current))value.add(new Option(current+" (not on this board)",current));
        for(const v of list)value.add(new Option(k==="layer"?layerLabel(v):v,v));
        if(current!=null)value.value=current;
      }
      kind.onchange=()=>{
        const k=kind.value;
        if(k==="all")r[key]=records.selector("all");
        else{const list=choices(k);if(!list.length){kind.value=selected()?.kind||"query";return report(Error(empty[k]));}r[key]=records.selector(k,list[0]);}
        feedback.textContent="";fill();preview.textContent=scopeQuery(r[key]);
      };
      value.onchange=()=>{r[key]=records.selector(kind.value,value.value);preview.textContent=scopeQuery(r[key]);};
      fill();const row=el("div",null,"rules-scope-row");row.append(kind,value);
      const scopeEntities=()=>{
        let eff=null;try{eff=effective(doc,project);}catch{eff=null;}
        const mergeNames=(...lists)=>{
          const seen=new Set(),out=[];
          for(const list of lists)for(const raw of list||[]){
            if(typeof raw!=="string")continue;
            const v=raw.trim(),k=v.toLowerCase();
            if(!k||seen.has(k))continue;
            seen.add(k);out.push(v);
          }
          return out;
        };
        const xs=globalThis.WaffleSignals?.xsView?.(doc,project,ctx.store?{store:ctx.store}:undefined)||doc.lengthTuning;
        return {
          nets:mergeNames(netList(),Object.values(eff?.netClasses||{}).flat(),(eff?.diffPairs||[]).flatMap(p=>[p?.positive,p?.negative])),
          netClasses:builtin("All Nets",mergeNames(Object.keys(eff?.netClasses||{}),Object.keys(working.netClasses||{}))),
          diffPairs:mergeNames((eff?.diffPairs||[]).map(p=>p?.name),(working.diffPairs||[]).map(p=>p?.name)),
          diffPairClasses:builtin("All Differential Pairs",mergeNames(Object.keys(eff?.diffPairClasses||{}),Object.keys(working.diffPairClasses||{}))),
          layers:[...copperLayers,...otherLayers],
          components,
          componentClasses:builtin("All Components",componentClassNames),
          signals:signalNames.signals,
          tags:signalNames.tags,
          xsignals:mergeNames((xs?.xSignals||[]).map(x=>x?.name)),
          xsignalClasses:mergeNames(Object.keys(xs?.xSignalClasses||{}),(xs?.xSignals||[]).map(x=>x?.class)),
          rooms:(doc.rooms||[]).map(x=>x.name).filter(Boolean),
          polygons:[...new Set((doc.items||[]).filter(i=>i.kind==="polygon"&&i.name).map(i=>i.name))]
        };
      };
      const ctrl=globalThis.WaffleQuery?.scopeField?.({row,kind,value,preview,rule:r,key,scopeQuery,project,doc,defs:ctx.defs,working,entities:scopeEntities,host:globalThis.WaffleNavHost,legend});
      if(ctrl)scopeControllers.push(ctrl);
      fs.append(row,el("span","Query","rules-field-label"),preview);return fs;
    }
    function numberField(input, r, path, options) {
      const target={scope:"rule",documentId:doc.id,ruleId:r.id,path};
      globalThis.WaffleLazy?.numericField?.(input,{...options,target,project,rejectedScope:d,
        onRestoreError:m=>{if(m){if(!feedback.textContent)report(Error(m));}else feedback.textContent="";},
        prior:()=>{const ui=globalThis.WaffleNumericFields, k=ui.key(target);return fieldDrafts.has(k)?fieldDrafts.get(k).entry:ui.stored(project,target);},
        stage:entry=>{const ui=globalThis.WaffleNumericFields,k=ui.key(target);
          if(entry || ui.stored(project,target))fieldDrafts.set(k,{target,entry});else fieldDrafts.delete(k);}
      });
    }
    function lengthInput(r,f,target,key,label,inherit,path=[key]){
      const input=el("input"),optional=f.optional||inherit!==undefined;
      input.type="text";input.inputMode="decimal";input.autocomplete="off";input.setAttribute("aria-label",label+" ("+unit+")");
      input.placeholder=inherit!==undefined?(inherit==null?"—":String(lengthValue(inherit,unit))):optional?"No limit":"";
      numberField(input,r,path,{unit,storageUnit:"mm",nanometres:true,optional,max:f.signed?100:f.upper ?? MAX_LENGTH,min:f.signed?-100:0});
      const show=()=>{input.value=target()?.[key]==null?"":String(lengthValue(target()[key],unit));};show();
      const bad=m=>{input.setAttribute("aria-invalid","true");input.dataset.numericError=m;report(Error(m));};
      input.onchange=()=>{
        const text=input.value.trim();let v=null;
        if(text){v=parseLength(text,unit);if(!Number.isFinite(v))return bad("Enter a length such as 0.2, 0.2mm or 8mil.");}
        else if(!optional)return bad(label+" requires a value.");
        const obj=target(true),had=own(obj,key),before=obj[key];
        if(v==null&&inherit!==undefined)delete obj[key];else obj[key]=v;
        try{if(v!=null)checkLength(f,v,label);checkRanges(r);}
        catch(e){if(had)obj[key]=before;else delete obj[key];target(false);return bad(e.message);}
        target(false);input.removeAttribute("aria-invalid");delete input.dataset.numericError;feedback.textContent="";show();
      };
      const wrap=el("span",null,"rules-length");wrap.append(input,el("span",unit,"rules-unit"));return wrap;
    }
    function constraintsEditor(r){
      const t=TYPES[r.type],fs=el("fieldset",null,"rules-constraints"),grid=el("div",null,"rules-form"),extras=[];
      fs.append(el("legend","Constraints"));
      if(!t.fields.length){fs.append(el("p","This rule has no values. Every net in scope is checked.","rules-help"));return fs;}
      for(const f of t.fields){
        if(f.kind==="length")grid.append(field(f.label,lengthInput(r,f,()=>r,f.key,f.label),f.info?"Used by routing tools. Not checked.":null));
        else if(f.kind==="ps"){const n=el("input");n.type="number";n.min=f.signed?"-1000000":"0";n.max="1000000";n.step="0.1";n.value=r[f.key]==null?"":String(r[f.key]);n.placeholder=f.optional?"none":"";n.setAttribute("aria-label",f.label);
          numberField(n,r,[f.key],{unit:"ps",min:f.signed?-1e6:0,max:1e6,optional:!!f.optional});
          n.onchange=()=>{const t=n.value.trim(),had=own(r,f.key),before=r[f.key],v=!t?null:Number(t);
            if(v==null)r[f.key]=null;else r[f.key]=v;
            try{checkField(f,v,f.label);checkRanges(r);}
            catch(e){if(had)r[f.key]=before;else delete r[f.key];n.value=before==null?"":String(before);n.setAttribute("aria-invalid","true");n.dataset.numericError=e.message;return report(e);}
            n.removeAttribute("aria-invalid");delete n.dataset.numericError;feedback.textContent="";};
          grid.append(field(f.label,n));}
        else if(f.kind==="volts"){const n=el("input");n.type="number";n.step="any";n.value=String(r[f.key]);n.setAttribute("aria-label",f.label);
          numberField(n,r,[f.key],{unit:"V"});
          n.onchange=()=>{const v=n.valueAsNumber;if(!Number.isFinite(v)){n.value=String(r[f.key]);return report(Error("Enter a finite supply voltage."));}r[f.key]=v;};grid.append(field(f.label,n));}
        else if(f.kind==="amps"){const n=el("input");n.type="number";n.min="0";n.max="1000";n.step="0.1";n.value=String(r[f.key]??0);n.setAttribute("aria-label",f.label);
          numberField(n,r,[f.key],{unit:"A",min:0,max:1000});
          n.onchange=()=>{const v=Number(n.value.trim()||0);if(!Number.isFinite(v)||v<0||v>1000){n.value=String(r[f.key]??0);return report(Error(f.label+" must be a current from 0 to 1000 A."));}r[f.key]=v;feedback.textContent="";};
          grid.append(field(f.label,n,"0 uses the Net currents or Class currents in the rule file, if any."));}
        else if(f.kind==="bool"&&f.optional){
          const c=el("select");for(const [label,value] of [["Unspecified",""],["Yes","true"],["No","false"]])c.add(new Option(label,value));
          c.value=r[f.key]==null?"":String(r[f.key]);c.setAttribute("aria-label",f.label);
          c.onchange=()=>{if(c.value==="")delete r[f.key];else r[f.key]=c.value==="true";};grid.append(field(f.label,c));
        }
        else if(f.kind==="bool"){const c=el("input");c.type="checkbox";c.checked=r[f.key];c.setAttribute("aria-label",f.label);c.onchange=()=>{r[f.key]=c.checked;};grid.append(field(f.label,c));}
        else if(f.kind==="choice"){const s=el("select");s.setAttribute("aria-label",f.label);for(const [k,label] of f.options)s.add(new Option(label,k));s.value=String(r[f.key]);
          s.onchange=()=>{r[f.key]=f.options.find(([k])=>String(k)===s.value)[0];};grid.append(field(f.label,s));}
        else if(f.kind==="integer"){
          const n=el("input");n.type="number";n.min=String(f.min);n.max=String(f.max);n.step="1";n.value=String(r[f.key]);n.setAttribute("aria-label",f.label);
          numberField(n,r,[f.key],{unit:"",min:f.min,max:f.max,integer:true});
          n.onchange=()=>{const v=Number(n.value);if(!Number.isInteger(v)||v<f.min||v>f.max){n.value=String(r[f.key]);return report(Error(f.label+" must be a whole number from "+f.min+" to "+f.max+"."));}r[f.key]=v;feedback.textContent="";};
          grid.append(field(f.label,n));
        }
        else if(f.kind==="profile")grid.append(field(f.label,profileSelect(r,f),"Min, preferred and max come from the stack-up profile on each layer."));
        else if(f.kind==="layers")extras.push(layersEditor(r,f));
        else if(f.kind==="connectTable")extras.push(connectTable(r,f));
        else if(f.kind==="dfaMatrix")extras.push(el("p",(r[f.key]||[]).length+" package pairs. Edit the matrix in Design → Constraint manager → DFA.","rules-help"));
        else if(f.kind==="clearanceMatrix")extras.push(clearanceMatrix(r,f));
        else if(f.kind==="layerTable"&&(!f.optional||r[f.key]&&Object.keys(r[f.key]).length))extras.push(layerTable(r,f));
      }
      fs.append(grid,...extras);
      // A new minimum clearance shows at once in the matrix's empty cells.
      const mx=extras.find(x=>x.refresh);if(mx)fs.addEventListener("change",e=>{if(!mx.contains(e.target))mx.refresh();});
      return fs;
    }
    // Clearance object-kind matrix: "Single value for all" (the default, no matrix stored)
    // or a lower-triangular grid of gaps; an empty cell uses the minimum clearance.
    const SHORT={track:"Track",arc:"Arc",smd:"SMD",th:"TH",via:"Via",fill:"Fill",poly:"Poly",region:"Region",text:"Text",hole:"Hole"};
    function clearanceMatrix(r,f){
      const box=el("div",null,"rules-matrix-box"),mode=el("div",null,"rules-units rules-matrix-mode"),note=el("small",null,"rules-note");
      const wrap=el("div",null,"rules-table-wrap rules-matrix-wrap"),table=el("table",null,"rules-matrix ui-matrix");
      mode.setAttribute("role","group");mode.setAttribute("aria-label",f.label);wrap.append(table);
      let stash=r.objects?{...r.objects}:{};
      const single=button("Single value for all",()=>use(false)),perKind=button("Per object kind",()=>use(true));
      mode.append(single,perKind);
      function use(on){
        if(on===!!r.objects)return;
        if(on)r.objects={...stash};else{stash={...r.objects};r.objects=null;}
        status.textContent=on?"Per object kind: set a cell to override the minimum clearance for that pair.":"Single value: the minimum clearance applies to every pair."+(Object.keys(stash).length?" Switch back before closing to keep the "+Object.keys(stash).length+" cell values.":"");
        paint();(on?perKind:single).focus();
      }
      function cellInput(a,b){
        const k=clearKey(a,b),input=el("input",null,"ui-field-number"),label="Clearance "+CLEAR_KINDS[CK_INDEX.get(a)][1]+" to "+CLEAR_KINDS[CK_INDEX.get(b)][1];
        input.type="text";input.inputMode="decimal";input.autocomplete="off";input.setAttribute("aria-label",label+" ("+unit+")");
        numberField(input,r,["objects",k],{unit,storageUnit:"mm",nanometres:true,optional:true,min:0,max:MAX_LENGTH});
        // An empty hole cell is not checked (a plated hole lies inside its pad); others inherit the gap.
        const hole=a==="hole"||b==="hole";
        input.placeholder=hole?"—":String(lengthValue(r.gap,unit));input.value=own(r.objects,k)?String(lengthValue(r.objects[k],unit)):"";
        input.dataset.valueSource=own(r.objects,k)?"override":"inherited";input.title=label+(hole?": empty = not checked":": empty = minimum clearance");
        input.onchange=()=>{
          const text=input.value.trim();
          if(!text){delete r.objects[k];input.dataset.valueSource="inherited";input.removeAttribute("aria-invalid");delete input.dataset.numericError;feedback.textContent="";return;}
          const v=parseLength(text,unit);
          if(!Number.isFinite(v)||v<0||v>MAX_LENGTH){const msg=label+": enter a length from 0 to 1000 mm, such as 0.2, 0.2mm or 8mil.";input.setAttribute("aria-invalid","true");input.dataset.numericError=msg;return report(Error(msg));}
          r.objects[k]=v;input.value=String(lengthValue(v,unit));input.dataset.valueSource="override";input.removeAttribute("aria-invalid");delete input.dataset.numericError;feedback.textContent="";
        };
        return input;
      }
      function paint(){
        const on=!!r.objects;
        single.setAttribute("aria-pressed",String(!on));perKind.setAttribute("aria-pressed",String(on));wrap.hidden=!on;
        note.textContent=on?"Gap between two kinds of object, in "+unit+". Empty cells use the minimum clearance ("+formatLength(r.gap,unit)+"), except Hole cells (—), which are checked only where set. Poly cells are kept for Altium: pours use their own clearance. Text cells apply to text on copper layers, which has no net."
          :"The minimum clearance applies to every pair of objects. Choose Per object kind for a different gap between, for example, SMD pads and vias.";
        table.replaceChildren();if(!on)return;
        const thead=el("thead"),hr=el("tr"),tbody=el("tbody");
        hr.append(el("th",""));for(const [k,label] of CLEAR_KINDS){const th=el("th",SHORT[k]);th.title=label;th.scope="col";hr.append(th);}
        thead.append(hr);
        CLEAR_KINDS.forEach(([a,label],i)=>{
          const tr=el("tr"),th=el("th",label);th.scope="row";tr.append(th);
          CLEAR_KINDS.forEach(([b],j)=>{const td=el("td");if(j<=i&&!(a==="hole"&&b==="hole"))td.append(cellInput(a,b));else td.className="is-blank";tr.append(td);});
          tbody.append(tr);
        });
        table.append(thead,tbody);
      }
      box.refresh=paint;
      box.append(el("span",f.label,"rules-field-label"),mode,note,wrap);paint();
      return box;
    }
    function profileSelect(r,f){
      const s=el("select");s.setAttribute("aria-label",f.label);s.add(new Option("None (use the values below)",""));
      let list=[];try{list=globalThis.WaffleStackup?.impedanceProfiles?.(doc,ctx.defs)||[];}catch{list=[];}
      for(const p of list.filter(p=>f.profileTypes.includes(p.type)))s.add(new Option(p.name+" · "+p.target+" Ω "+(p.type.includes("diff")?"differential":"single-ended"),p.id));
      if(r.impedanceProfile&&!list.some(p=>p.id===r.impedanceProfile))s.add(new Option(r.impedanceProfile+" (not in the stack-up)",r.impedanceProfile));
      s.value=r.impedanceProfile||"";
      if(!list.length)s.title="Define profiles in the Layer Stack Manager, Impedance tab.";
      s.onchange=()=>{r.impedanceProfile=s.value||null;};
      return s;
    }
    function layersEditor(r,f){
      const box=el("div",null,"rules-checks");box.setAttribute("role","group");box.setAttribute("aria-label",f.label);
      box.append(el("span",f.label,"rules-field-label"));
      for(const layer of [...new Set([...copperLayers,...r.excluded])]){
        const c=el("input"),l=el("label",null,"rules-check");c.type="checkbox";c.checked=!r.excluded.includes(layer);
        c.onchange=()=>{r.excluded=c.checked?r.excluded.filter(x=>x!==layer):[...r.excluded,layer];};
        l.append(c,el("span",layerLabel(layer)));box.append(l);
      }
      return box;
    }
    // Polygon Connect Style rows for through-hole pads, SMD pads and vias. An
    // empty cell inherits the rule value.
    function connectTable(r,f){
      const wrap=el("div",null,"rules-table-wrap"),table=el("table",null,"ui-table rules-table rules-layer-table"),hr=el("tr"),tbody=el("tbody");
      const fields=CONNECT_KEYS.map(k=>TYPES.polygonConnect.fields.find(x=>x.key===k));
      for(const h of ["Object",...fields.map(x=>x.label)])hr.append(el("th",h));
      const thead=el("thead");thead.append(hr);table.append(thead,tbody);
      for(const [kind,title] of CONNECT_KINDS){
        const tr=el("tr");tr.append(el("td",title));
        let row=r.kinds[kind]?{...r.kinds[kind]}:{};
        const target=write=>{
          if(write===true)return row;
          if(write===false){if(Object.keys(row).length)setOwn(r.kinds,kind,row);else delete r.kinds[kind];}
          return row;
        };
        for(const x of fields){
          const td=el("td");
          if(x.kind==="length")td.append(lengthInput(r,{...x,optional:true},target,x.key,title+" "+x.label,r[x.key],["kinds",kind,x.key]));
          else{
            const sel=el("select");sel.setAttribute("aria-label",title+" "+x.label);
            const inherited=x.options.find(([k])=>k===r[x.key])?.[1]??"";
            sel.add(new Option("Rule ("+inherited+")",""));for(const [k,label] of x.options)sel.add(new Option(label,k));
            sel.value=row[x.key]==null?"":String(row[x.key]);
            sel.onfocus=()=>{sel.options[0].text="Rule ("+(x.options.find(([k])=>k===r[x.key])?.[1]??"")+")";};
            sel.onchange=()=>{const opt=x.options.find(([k])=>String(k)===sel.value);if(opt)target(true)[x.key]=opt[0];else delete target(true)[x.key];target(false);};
            td.append(sel);
          }
          tr.append(td);
        }
        tbody.append(tr);
      }
      wrap.append(table);
      const box=el("div",null,"rules-layer-box");box.append(el("span",f.label,"rules-field-label"),el("small","Leave a cell empty to use the rule value. Rows apply to through-hole pads, surface-mount pads and vias respectively.","rules-note"),wrap);
      return box;
    }
    function connectHelp(){
      const box=el("details",null,"rules-auto-help");box.open=true;
      box.append(el("summary","How Auto (smart) decides"));
      const list=el("ol");
      for(const line of [
        "Per-pad overrides stored on the polygon win, then the highest-priority matching rule, then the polygon's Connect Style.",
        "Vias connect directly: they are not soldered, and a direct joint has the lowest impedance.",
        "Exposed and thermal pads (EP, PAD, or the largest pad of a QFN or DPAK) connect directly for heat transfer, with a via-array hint.",
        "Small SMD passives (0201 to 0805) get reliefs on every net, so both ends heat evenly and do not tombstone.",
        "Through-hole pads get reliefs for hand soldering.",
        "Other SMD pads connect directly on power and high-current nets: a Power net class, a current of 0.5 A or more, names such as VCC, VDD, VIN, VBUS, VBAT, PWR, +5V or 3V3, a Width rule preferring at least the power width above, or nets of inductors, fuses, transistors, regulators, shunts and paralleled connector pins. Ground counts only when a class, current or width flags it as a current return.",
        "Relief spokes are widened so their total cross-section carries the net current (Net currents or Class currents, IPC-2221/2152 approximation with the stackup copper thickness and the temperature rise above), clamped to the pad width."
      ])list.append(el("li",line));
      box.append(list);return box;
    }
    // Net currents (A) used by Auto spoke sizing. Class currents are set under Net Classes.
    function currentsEditor(){
      const fs=el("fieldset",null,"rules-scope rules-currents"),list=el("div",null,"rules-form");
      fs.append(el("legend","Net currents"),el("small","Amperes each net carries. Auto widens relief spokes to carry it and treats 0.5 A or more as a power net.","rules-note"));
      const currents=working.netCurrents||(working.netCurrents={});
      function paint(){
        list.replaceChildren();
        for(const net of Object.keys(currents).sort(cmp)){
          const amps=el("input");amps.type="number";amps.min="0.001";amps.step="any";amps.dataset.numericUnit="A";amps.value=String(currents[net]);amps.setAttribute("aria-label","Current of "+net+" in amperes");
          amps.onchange=()=>{const v=Number(amps.value);if(!(v>0)||v>10000){amps.value=String(currents[net]);return report(Error("Enter a current between 0 and 10000 A."));}currents[net]=v;feedback.textContent="";};
          const remove=button("Remove",()=>{delete currents[net];paint();});remove.setAttribute("aria-label","Remove current of "+net);
          const row=el("span",null,"rules-length");row.append(amps,el("span","A","rules-unit"),remove);list.append(field(net,row));
        }
        const pick=el("select"),amps=el("input");pick.setAttribute("aria-label","Net");amps.type="number";amps.min="0.001";amps.step="any";amps.dataset.numericUnit="A";amps.placeholder="A";amps.setAttribute("aria-label","Current in amperes");
        for(const n of netList().filter(n=>!own(currents,n)))pick.add(new Option(n,n));
        const add=button("Add",()=>{const v=Number(amps.value);if(!pick.value)return report(Error("This board has no other named nets."));
          if(!(v>0)||v>10000)return report(Error("Enter a current between 0 and 10000 A."));setOwn(currents,pick.value,v);feedback.textContent="";paint();});
        const row=el("span",null,"rules-length");row.append(pick,amps,add);list.append(field("Add net",row));
      }
      paint();fs.append(list);return fs;
    }
    function layerTable(r,f){
      const wrap=el("div",null,"rules-table-wrap"),table=el("table",null,"ui-table rules-table rules-layer-table"),hr=el("tr"),tbody=el("tbody");
      const keys=f.keys,labels=keys.map(k=>TYPES[r.type].fields.find(x=>x.key===layerValueKey(r.type,k)));
      for(const h of ["Layer",...labels.map(x=>x.label)])hr.append(el("th",h));
      const thead=el("thead");thead.append(hr);table.append(thead,tbody);
      for(const layer of [...new Set([...copperLayers,...Object.keys(r.layers)])]){
        const tr=el("tr"),name=el("td",layerLabel(layer));tr.append(name);
        let row=r.layers[layer]?{...r.layers[layer]}:{};
        // Edits go to a row object that is attached only while it has values.
        const target=write=>{
          if(write===true)return row;
          if(write===false){if(Object.keys(row).length)setOwn(r.layers,layer,row);else delete r.layers[layer];}
          return row;
        };
        labels.forEach((x,i)=>{const td=el("td");td.append(lengthInput(r,{...x,optional:true},target,keys[i],layerLabel(layer)+" "+x.label,r[layerValueKey(r.type,keys[i])],["layers",layer,keys[i]]));tr.append(td);});
        tbody.append(tr);
      }
      wrap.append(table);
      const box=el("div",null,"rules-layer-box");box.append(el("span",f.label,"rules-field-label"),el("small","Leave a cell empty to use the rule value shown in grey.","rules-note"),wrap);
      return box;
    }

    // Altium source rules: browse, copy a minimum, or convert whole records.
    function useCandidate(c){
      const records=globalThis.WaffleDesignQueryRecord, [type,key]=legacyCandidate[c.key];
      const scope=records.selector(c.net?"net":"all",c.net);
      let r=rulesOf(type).find(x=>{const s=records.toSelector(x.scope);return (c.net?s?.kind==="net"&&s.value===c.net:s?.kind==="all")&&(!x.scope2||records.isAll(x.scope2));});
      if(!r){r=make(type,uniqueName(TYPES[type].altium+(c.net?"_"+c.net:"")),{scope});place(r,c.net?1:rulesOf(type).length+1);}
      r[key]=c.value;
      for(const group of TYPES[type].ranges||[])if(group.includes(key)){const i=group.indexOf(key);
        group.forEach((k,j)=>{if(r[k]!=null&&(j<i&&r[k]>c.value+EPS||j>i&&r[k]<c.value-EPS))r[k]=null;});}
      return r;
    }
    function sourcesView(){
      pane.append(el("h3","Altium source rules"));
      if(!sources.length){pane.append(el("p","Import an Altium .RUL file with Import rules, or open an Altium PCB, to browse its rules here.","rules-help"));return;}
      pane.append(el("p","Use copies a supported minimum into the matching Waffle rule. Add as rule converts the whole record with its scope. Apply to keep the changes and the source records.","rules-help"));
      const tools=el("div",null,"rules-toolbar");
      tools.append(button("Replace with supported rules",()=>{
        const originalSet=sources===openedSources&&JSON.stringify(normalize(working))===baseline&&JSON.stringify([...extras])===extrasBase;
        const r=replaceWithSource(working,sources,sourceView());
        for(const [id,record] of r.origins)extras.set(id,{boards:[doc.id],origin:{kind:"import",tool:"Altium",board:doc.id,record}});
        if(sources===openedSources){
          const selFromSource=sourceCheckSelection(sourceView());
          if(selFromSource)checkSel=readCheckSel(selFromSource);
        }
        sourceAdoption=originalSet&&r.converted?{rules:JSON.stringify(normalize(working)),extras:JSON.stringify([...extras])}:null;
        status.textContent=r.converted+" of "+r.total+" source rules converted. "+r.types+" rule types replaced.";paintTree();paintPane();
      }),button("Export source .RUL",safe(async()=>{await ctx.exportFile((doc.name||"Board").replace(/[\\/:*?"<>|]/g,"-")+".RUL",D.write(sources));})));
      const conversions=sourceConversions(sources,sourceView()),search=el("input"),list=el("div",null,"work-list rules-sources");
      search.type="search";search.placeholder="Find by name, kind or scope";search.setAttribute("aria-label","Find Altium rules");search.value=sourceQuery;
      search.oninput=()=>{sourceQuery=search.value;paintSources();};
      pane.append(tools,WaffleUI.searchField(search,{cls:"rules-find",type:true}),list);
      function paintSources(){
        list.replaceChildren();const needle=sourceQuery.trim().toLowerCase();
        const rows=sources.map((line,i)=>({line,i,r:D.describe(line)})).filter(({r})=>[r.name,r.kind,r.first,r.second].join(" ").toLowerCase().includes(needle));
        for(const {i,r} of rows.slice(0,100)){
          const card=el("details",null,"source-rule"),scopeText=r.first+(r.second&&r.second!=="All"?" ↔ "+r.second:"");
          card.append(el("summary",r.name+(r.enabled?"":" · Disabled")),el("p",r.kind+" · "+(scopeText||"Unspecified scope")+(r.priority?" · Priority "+r.priority:"")));
          const actions=el("div",null,"rules-toolbar"),converted=conversions[i];
          if(r.candidate&&converted.rule&&!converted.warning){const c=r.candidate;
            actions.append(button("Use "+formatLength(c.value,unit)+" for "+c.label.toLowerCase(),safe(()=>{
              const rule=useCandidate(c);paintTree();
              status.textContent=c.label+" set for "+(c.net||doc.name)+" in "+rule.name+". Apply to save this minimum.";
            })));}
          if(converted.rule){
            const records=rulesOf(converted.rule.type).map(rule=>extras.get(rule.id)?.origin).map(origin=>origin?.board===doc.id?origin.record:null);
            if(!records.includes(i+1))actions.append(button("Add as rule",()=>{
              const rule={...converted.rule,id:newId(),name:uniqueName(converted.rule.name)};
              let position=1;
              for(const [j,record] of records.entries()){
                const prior=record&&conversions[record-1];if(!prior)continue;
                if(prior.priority>converted.priority||prior.priority===converted.priority&&prior.index>i){position=j+1;break;}
                position=j+2;
              }
              extras.set(rule.id,{boards:[doc.id],origin:{kind:"import",tool:"Altium",board:doc.id,record:i+1}});place(rule,position);
              status.textContent=rule.name+" added at priority "+rule.priority+".";paintTree();paintSources();
            }));
          }else card.append(el("small","Not converted: "+converted.reason,"rules-note"));
          if(converted.warning)card.append(el("small",converted.warning,"rules-note"));
          if(actions.childElementCount)card.append(actions);
          const raw=el("details"),pairsList=el("dl",null,"rule-properties");raw.append(el("summary","Source fields"),pairsList);
          raw.ontoggle=()=>{if(!raw.open||pairsList.childElementCount)return;for(const [key,value] of Object.entries(r.fields))pairsList.append(el("dt",key),el("dd",value||"—"));};
          card.append(raw);list.append(card);
        }
        if(rows.length>100)list.append(el("p","Showing 100 of "+rows.length+" matches. Refine the search to see more.","rules-help"));
        if(!rows.length)list.append(el("p","No matching rules.","rules-help"));
      }
      paintSources();
    }

    // Replacing a .RUL file can reorder records or remove them. Index only
    // unambiguous originals, so a previous native edit never attaches to an unrelated rule.
    function sourcePositions(next){
      const positions=new Map();
      next.forEach((line,i)=>positions.set(line,positions.has(line)?null:i+1));
      return positions;
    }
    async function store(){
      const ui=globalThis.WaffleNumericFields;
      if(ui?.pending(d) && !await ui.flush(d))return false;
      for(const ctrl of [...scopeControllers])if(ctrl?.flush)await ctrl.flush();
      // Accepting the source rules re-signs the stored copper under them: their scopes need the compiler.
      if(sourceAdoption&&!globalThis.WaffleDesignQuery&&globalThis.WaffleLazy?.need)await WaffleLazy.need("WaffleDesignQuery");
      const invalidScope=d.querySelector(".rules-query-input:not([hidden]):invalid");
      if(invalidScope){invalidScope.focus();throw Error(invalidScope.validationMessage);}
      const data=normalize(working);validate(data);
      const json=JSON.stringify(data),extrasNow=JSON.stringify([...extras]),ercNow=JSON.stringify(ercWork);
      const nextCheckSel=normalizeCheckSel(checkSel),checkSelNow=JSON.stringify(nextCheckSel),checkSelChanged=checkSelNow!==checkSelBase;
      const limitsChanged=json!==baseline||extrasNow!==extrasBase||ercNow!==ercBase,sourcesChanged=sources!==openedSources;
      if((editorProject&&editorProject()!==project)||(sourceView().sourceRules||emptySources)!==openedSources)
        throw Error("The board or its original rules have changed. Reopen the Rules editor to use the current source.");
      if(sourcesChanged&&doc.sourceRules===undefined&&!globalThis.WaffleImportReports?.setSourceRules)
        throw Error("The import report is unavailable. Reopen the Rules editor to import this rule file.");
      const calculationChanged=JSON.stringify([calcRules,calcDefaults])!==JSON.stringify([calcBase,calcDefaultsBase]);
      const applyCheckSel=()=>{
        if(!checkSelChanged)return;
        if(nextCheckSel)doc.ruleCheckSelection=nextCheckSel;
        else delete doc.ruleCheckSelection;
      };
      if(limitsChanged||sourcesChanged||calculationChanged||fieldDrafts.size||checkSelChanged)ctx.edit(()=>{
        let adopted;
        if(sourcesChanged){
          const positions=sourcePositions(sources);
          adopted=new Set((doc.appliedSourceRuleRecords||[]).map(n=>positions.get(openedSources[n-1])).filter(Boolean));
        }
        if(limitsChanged || fieldDrafts.size){
          // The project rule book: this board's rules and the schematic rules.
          const commit=()=>{
            P.edit(project,b=>{P.setBoard(b,project,doc,JSON.parse(json),extras);P.setErc(b,[...ercWork,...b.list.filter(r=>r.type===P.CALCULATION)]);});
            applyCheckSel();
          };
          if(!sourcesChanged&&sourceAdoption?.rules===json&&sourceAdoption.extras===extrasNow)adoptSourcePours(doc,project,ctx.defs,commit);
          else commit();
        }else if(checkSelChanged){
          applyCheckSel();
        }
        for(const {target,entry} of fieldDrafts.values())globalThis.WaffleNumericFields.remember(project,target,entry);
        if(calculationChanged)P.edit(project,b=>P.setCalculationOptions(b,calcRules,calcBase,calcDefaults,calcDefaultsBase));
        if(adopted){
          if(sources.length!==openedSources.length||sources.some((line,i)=>line!==openedSources[i]))doc.sourceRulesReplaced=true;
          if(doc.sourceRules!==undefined)doc.sourceRules=sources.slice();
          else globalThis.WaffleImportReports.setSourceRules(doc,sources,pickedRuleFile);
          pickedRuleFile=undefined;
          openedSources=sources=sourceView().sourceRules||emptySources;
          for(const r of project.rules?.list||[]){
            const o=r.origin;
            if(o?.kind==="import"&&o.tool==="Altium"&&o.board===doc.id&&Number.isInteger(o.record)&&o.record>=1&&o.record<=sources.length)adopted.add(o.record);
          }
          if(adopted.size)doc.appliedSourceRuleRecords=[...adopted].sort((a,b)=>a-b);
          else delete doc.appliedSourceRuleRecords;
        }
      // The rule book, the board's own fields (its source rules, its stored copper's signature), what was
      // typed in the fields and, on the other boards, what a rule edit writes: no object's content.
      },undefined,[...P.touched(project),{doc,items:[],fields:true},{fields:true}]);
      if(fieldDrafts.size){fieldDrafts.clear();globalThis.WaffleNumericFields.attachHost(globalThis.WaffleNavHost);}
      calcBase=copyRules(calcRules);calcDefaultsBase={...calcDefaults};
      baseline=json;savedWorking=JSON.stringify(working);extrasBase=extrasNow;ercBase=ercNow;checkSelBase=checkSelNow;sourceAdoption=null;return true;
    }
    // ---- project rule fields: severity, and (with several boards) the boards a rule applies to
    function v3Fields(r){
      if(!P)return [];
      const x=extras.get(r.id)||{},out=[],sev=el("select");sev.setAttribute("aria-label","Severity");
      for(const [v,label] of [["","Error (default)"],["fatal","Fatal"],["error","Error"],["warning","Warning"],["hint","Hint"],["off","Off"]])sev.add(new Option(label,v));
      sev.value=x.severity||"";sev.onchange=()=>{const y={...(extras.get(r.id)||{})};if(sev.value)y.severity=sev.value;else delete y.severity;extras.set(r.id,y);};
      out.push(field("Severity",sev,"Off turns the rule off; Warning and Hint report without failing the check."));
      if(allBoards.length>1){
        const box=el("div",null,"rules-boards"),now=allBoards.filter(b=>P.appliesToBoard(x,b.id)).map(b=>b.id);
        for(const b of allBoards){const l=el("label"),c=el("input");c.type="checkbox";c.checked=now.includes(b.id);c.disabled=b===doc;
          c.onchange=()=>{const y={...(extras.get(r.id)||{})},set=new Set(allBoards.filter(b=>P.appliesToBoard(y,b.id)).map(b=>b.id));y.exceptBoards=null;if(c.checked)set.add(b.id);else set.delete(b.id);set.add(doc.id);
            y.boards=allBoards.map(q=>q.id).filter(id=>set.has(id));if(y.boards.length===allBoards.length)delete y.boards;extras.set(r.id,y);};
          l.append(c," "+b.name);box.append(l);}
        out.push(field("Boards",box,"The boards this rule applies to."));
      }
      return out;
    }
    // ---- Rules for This…: the rules that apply to the object, the winner of each type first
    function forView(){
      pane.append(el("h3","Rules for this…"),el("p","The rules that apply to "+subjectText()+", by rule type in priority order. The first of each type applies; the others are shadowed.","rules-help"));
      const R2=compile(working,{doc,project,explicit:true}),o={net:subject.net||"",component:subject.component,layer:subject.layer,span:subject.layer?sideSpan(subject.layer):undefined,pair:R2.pairOfNet.get(subject.net)?.name};
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),thead=el("thead");
      for(const h of ["Type","Rule","Scope","Status"])hr.append(el("th",h));thead.append(hr);table.append(thead,tbody);
      let n=0;
      for(const type of ORDER){
        const hits=R2.byType[type].filter(r=>r.m1(o)||(r.m2&&r.m2(o)));
        hits.forEach((r,i)=>{n++;const tr=el("tr",null,i?"is-muted":"");tr.append(el("td",TYPES[type].title));const td=el("td");td.append(button(r.name,()=>select({kind:"rule",id:r.id}),"rules-link"));tr.append(td,el("td",scopeQuery(r.scope)+(r.scope2?" , "+scopeQuery(r.scope2):"")),el("td",i?"Shadowed by "+hits[0].name:"Applies"));tbody.append(tr);});
      }
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);pane.append(n?wrap:el("p","No rule applies to this object.","rules-help"));
    }
    const subjectText=()=>[subject.component&&"component "+subject.component,subject.net&&"net "+subject.net,subject.layer&&"layer "+subject.layer].filter(Boolean).join(", ")||"the selection";
    // ---- Signals and Tags: the signal model's view (signals.js); edits in the Signals panel
    function signalsView(){
      pane.append(el("h3","Signals and tags"),el("p","Net classes, differential pairs, their classes and xSignals are signals and tags. Rules scope to them with Signal and Tag (InSignal, HasTag); Net class, Differential pair and xSignal scopes read the same model. Edit them in the Signals panel.","rules-help"));
      pane.append(button("Open the Signals panel",()=>act("signals-panel")));
      const S=globalThis.WaffleSignals;if(!S)return;
      let M=null;try{M=S.model(project,doc);}catch(e){pane.append(el("p",e.message,"rules-help"));return;}
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),thead=el("thead");
      for(const h of ["Signal","Kind","Tags","Nets"])hr.append(el("th",h));thead.append(hr);table.append(thead,tbody);
      for(const s of M.signals.slice(0,500)){const tr=el("tr");for(const v of [s.name,s.kind,s.tags.join(", "),[...M.netsOfSignal(s.name)].join(", ")])tr.append(el("td",v));tbody.append(tr);}
      const L=M.legacy(),tags=el("table",null,"ui-table rules-table"),th=el("tr"),tb=el("tbody"),tt=el("thead");
      for(const h of ["Net class (tag)","Nets"])th.append(el("th",h));tt.append(th);tags.append(tt,tb);
      for(const [c,nets] of Object.entries(L.netClasses)){const tr=el("tr");tr.append(el("td",c),el("td",nets.join(", ")));tb.append(tr);}
      const w1=el("div",null,"rules-table-wrap"),w2=el("div",null,"rules-table-wrap");w1.append(table);w2.append(tags);
      pane.append(el("h4","Signals"),M.signals.length?w1:el("p","No signals declared.","rules-help"),el("h4","Tags as net classes"),Object.keys(L.netClasses).length?w2:el("p","No tags.","rules-help"));
    }
    // ---- Schematic: ERC checks as rules (severity per check), the connection matrix and net scope
    function schematicView(){
      pane.append(el("h3","Schematic"),el("p","Electrical rule checks as rules. Each check's severity applies to the whole schematic; a check can also be scoped (for example off for InComponentClass('TestPoints')). Off turns the check off.","rules-help"));
      const levels=E.fromStored(P.erc(project,{format:"atrium-rules",version:3,units:"mm",list:ercWork})).checks;
      const table=el("table",null,"ui-table rules-table"),hr=el("tr"),tbody=el("tbody"),thead=el("thead");
      for(const h of ["Group","Check","Severity","Scoped rules"])hr.append(el("th",h));thead.append(hr);table.append(thead,tbody);
      for(const c of E.CHECKS.filter(c=>!c.authored)){
        const type=P.ercType(c.id),sev=el("select");sev.setAttribute("aria-label",c.name+" severity");
        for(const [v,label] of [["off","Off"],["warning","Warning"],["error","Error"],["fatal","Fatal"]])sev.add(new Option(label,v));
        sev.value=P.LEVEL_SEVERITY[levels[c.id]]||"warning";
        const records=globalThis.WaffleDesignQueryRecord;
        sev.onchange=()=>{ercWork=ercWork.filter(r=>!(r.type===type&&records.isAll(r.scope)));if(sev.value!==P.LEVEL_SEVERITY[c.level])ercWork.push({id:"erc-"+c.id,type,name:type.slice(3),enabled:true,priority:1,scope:records.selector("all"),severity:sev.value,where:"schematic"});paintTree();};
        const scoped=ercWork.filter(r=>r.type===type&&r.scope&&!records.isAll(r.scope)).map(r=>scopeQuery(r.scope)+" → "+(r.severity||"error")).join("; ");
        const tr=el("tr"),td=el("td");td.append(sev);tr.append(el("td",c.group),el("td",c.name),td,el("td",scoped||"—"));tbody.append(tr);
      }
      const wrap=el("div",null,"rules-table-wrap");wrap.append(table);
      pane.append(wrap,button("Connection matrix and options…",()=>E.options(ctx),"rules-view-link"));
    }
    function calculationView(){
      const C=globalThis.WaffleCalculationChecks,L=globalThis.WaffleLazy;
      if(!C){
        if(!calcLoading&&L?.modules?.().includes("WaffleCalculationChecks"))calcLoading=L.need("WaffleCalculationChecks").then(()=>{
          if(sel.kind==="calculations"||sel.kind==="calculation-sheet")paintPane();
        },report).finally(()=>{calcLoading=null;});
        return;
      }
      const documentId=sel.kind==="calculation-sheet"?sel.id:null;
      if(!documentId)pane.append(el("h2",C.t("calculations.rules.title")));
      C.render(pane,{project,rules:calcRules,defaults:calcDefaults,documentId,showDefaults:!documentId,
        onEdit:safe(target=>C.focus(globalThis.WaffleNavHost,target))});
    }
    async function loadRuleFile(f){
      if(/\.rul$/i.test(f.name)){
        if(doc.sourceRules===undefined&&!globalThis.WaffleImportReports?.setSourceRules&&globalThis.WaffleLazy)
          await globalThis.WaffleLazy.need("WaffleImportReports");
        const bytes=typeof f.arrayBuffer==="function"?new Uint8Array(await f.arrayBuffer()):f.bytes instanceof Uint8Array?f.bytes:new Uint8Array(f.bytes||[]);
        const imported=D.read(bytes),positions=sourcePositions(imported);
        if(doc.sourceRules===undefined){
          const sidecars=globalThis.WaffleImportSidecars || await globalThis.WaffleLazy?.need("WaffleImportSidecars");
          if(!sidecars)throw Error("The original rule file could not be verified.");
          pickedRuleFile={file:f,bytes,sha256:await sidecars.sha(bytes)};
        }
        const linked=P.originRecords({...doc,sourceRules:sources},working.list.map(r=>({...r,origin:extras.get(r.id)?.origin})));
        for(const [id,x] of extras){
          const o=x.origin;
          if(o?.kind!=="import"||o.tool!=="Altium"||o.board!==doc.id)continue;
          const n=positions.get(sources[(o.record||linked.get(id))-1]);
          if(n)x.origin={...o,record:n};else x.origin=null;
        }
        sources=imported;sourceQuery="";select({kind:"sources"});
        status.textContent=imported.length+" source rules loaded. Use a minimum or add rules, then Apply to keep the source rules for this board.";return;
      }
      const content=f.text?await f.text():typeof f.arrayBuffer==="function"?new TextDecoder().decode(await f.arrayBuffer()):new TextDecoder().decode(f.bytes||[]);
      const data=validate(JSON.parse(content));working=migrate(data);select({kind:"root"});
      status.textContent="Imported "+f.name+(data.version===1?" (version 1, converted to rule records)":"")+". Apply to store these rules in the project.";
    }
    // The footer, as a document tab's: Import rules… and Export rules… and the status line, then Save and run DRC,
    // Apply (stores and stays open) and Save (stores and closes). No Cancel: the tab's × asks when there are unsaved changes.
    const footer=el("footer",null,"ui-split-foot rules-footer"),footStart=el("div",null,"ui-split-foot-start"),footEnd=el("div",null,"ui-split-foot-end");
    const saveRules=async()=>{if(!await store())return false;ctx.info("Rules updated");d.close();return true;};
    footStart.append(K.button("Import rules…",{run:safe(async()=>{
      const f=await ctx.pickFile([".waffle-rules",".rul"]);if(!f)return;
      await loadRuleFile(f);
    })}),K.button("Export rules…",{run:safe(async()=>{
      for(const ctrl of [...scopeControllers])if(ctrl?.flush)await ctrl.flush();
      const data=normalize(working);validate(data);
      await ctx.exportFile((project.name||"Board").replace(/[\\/:*?"<>|]/g,"-")+".waffle-rules",JSON.stringify(data,null,2));
    })}),line,alert);
    footEnd.append(K.button("Save and run DRC",{run:safe(async()=>{
      if(doc.kind!=="pcb")throw Error("Open a PCB layout to run checks on that board.");
      if(!await store())return;d.close();
      if(globalThis.WaffleNavHost)await WaffleNavHost.act("drc");
      else if(globalThis.WaffleEditorWorkflows)await WaffleEditorWorkflows.checkDRC(ctx);
      else ctx.info("Open a board in the editor to run Design Rule Check.");
    })}),K.button("Apply",{run:safe(async()=>{if(!await store())return;status.textContent="Rules applied.";ctx.info("Rules updated");})}),
    K.button("Save",{variant:"primary",run:safe(saveRules)}));
    footer.append(footStart,footEnd);
    // What Save would write: the rules, their project fields, the schematic and calculation rules, the check selection,
    // adopted source rules and typed field values.
    const unsaved=()=>JSON.stringify(working)!==savedWorking||JSON.stringify([...extras])!==extrasBase||JSON.stringify(ercWork)!==ercBase||
      JSON.stringify(normalizeCheckSel(checkSel))!==checkSelBase||sources!==openedSources||fieldDrafts.size>0||
      JSON.stringify([calcRules,calcDefaults])!==JSON.stringify([calcBase,calcDefaultsBase]);
    // The tab's ×: a clean editor closes; one with unsaved changes asks the app's question, Don't save · Cancel · Save.
    const canClose=()=>{
      if(!unsaved())return true;
      globalThis.WaffleLazy.need("WaffleDocTabs").then(T=>T.askSave("Rules and constraints")).then(choice=>{
        if(choice==="save")return safe(saveRules)();
        if(choice==="discard"&&d.open)d.close();
      },report);
      return false;
    };
    // A document tab in the active pane (doc-views.js), as the user chose: Escape shows the canvas again, its × closes the tab.
    const tabbed=!!(V&&globalThis.document&&ctx.tab!==false);
    d.addEventListener("keydown",e=>{if(e.key==="Escape"){e.preventDefault();if(tabbed)V.hide("rules");else d.close();}});
    d.append(head,body,footer);
    d.addEventListener("close",()=>{
      disposeScopes();
      // Closed from its tab (no button inside it took the focus): the keyboard goes back to the canvas, not the page.
      const focused=d.contains(document.activeElement);
      d.remove();
      if(focused)globalThis.WaffleNavHost?.canvas?.()?.focus({preventScroll:true});
      if(openEditor!==d)return;
      openEditor=null;
      if(tabbed)V.close("rules");
    },{once:true});
    // unsaved: what a project switch's or Install update's question reads (leave-project.js, through doc-views.js).
    if(tabbed)V.open("rules",{title:"Rules and constraints",icon:"book",mount:box=>box.append(d),canClose,unsaved,onClose:()=>{if(d.open)d.close();}});else document.body.append(d);
    if(ctx.section==="sources"&&sources.length)sel={kind:"sources"};/* import-rules.js: Review… */
    else if(ctx.section==="checks")sel={kind:"checks"};
    globalThis.WaffleShell?.adoptDialog?.(d,{defaultAction:false});
    paintTree();paintPane();if(typeof d.show==="function")d.show();else d.setAttribute("open","");
    applyTreeW(treeW);
    if(ctx.importRulesFile)safe(loadRuleFile)(ctx.importRulesFile);
    (tree.querySelector('.rules-node[tabindex="0"]')||tree.querySelector(".rules-node"))?.focus();
    return d;
  }

  // The DRC feature kit (as WaffleConnectivity.kit): feature extraction, the broad phase, exact gaps and
  // rule resolution, for checks outside drc() (drc-pours.js, the certificate store) without source patches.
  // The rule subjects of one board object, as the checks and the pour ask the rules about it: the
  // object, each pad of a part, and the hole of a drilled land. A keepout is also asked without its net.
  function ruleSubjects(i,defs,doc){
    const out=[];
    const land=(item,parent,kind)=>{
      const s=copperSubject(item,parent,kind);
      out.push(s);
      if(item.drill>0)out.push({...s,ck:"hole"});
      if(item.keepout&&s.net)out.push({...s,net:""});
    };
    if(i.kind==="part"){
      const top=i.layer==="Bottom"?"Bottom":"Top";
      out.push({id:i.id,item:i,component:i.ref,kind:"part",layer:top,span:sideSpan(top),at:[i.x,i.y],box:[i.x,i.y,i.x,i.y]});
      const pads=A.placedFootprint(defs,i,doc)?.pads||[];
      for(const p of pads)land(p.kind?p:{...p,kind:"pad"},i,"pad");
    }else land(i,null,i.kind==="polygon"?"polygon":i.kind==="label"||i.kind==="text"?"text":undefined);
    return out;
  }
  // Materialised rule scopes. A holder of a board (the editor, the pour worker, a check engine) keeps
  // one table for the rule types it reads and calls update() once per change it handles, before it
  // decides what to redo. The answer names the objects, beyond the edited ones, that a rule may now
  // treat differently: because they moved in or out of a scope, or because a rule that holds them
  // was added, removed, reordered or given another value.
  //   table = kit.membership(["clearance","polygonConnect"], {boxes: true})
  //   answer = table.update(board, compiled, changes)
  //     compiled  WaffleRules.compiled(board, …) for the board as it is now
  //     changes   {ids, items} from the journal when only this board's items changed since the last
  //               update (items: id → the live item, absent when removed); null when anything else
  //               may have changed too (rules, classes, signals, rooms, parameters, other documents).
  //               A part whose library definition changed counts as an edited item: the holder adds it.
  //   answer      {all, why, rules, nets, components, ids, boxes}: every object (all, with why and
  //               the rules that forced it when rules did), or the objects on the nets and components
  //               named, the objects named by id, and whatever lies in the boxes. A two-sided rule is
  //               named by one side: every pair it governs has an object from that side.
  //               "" among the nets names the objects asked about without a net (keepouts too).
  //   table.touches(answer, item, box)  whether an unedited item is among them (box: its extent)
  //   table.digest()  a short text of everything the table holds: equal digests mean equal scopes
  // {boxes: true} says the holder looks at answer.boxes; without it a region answers all.
  // The table keeps the last compiled rules it was given, to say what a changed rule used to hold.
  // The first update of a board answers all: nothing was held to compare. A holder that stored the
  // digest with its own results can tell from it that they still stand.
  function membership(types,options={}){
    types=[...types];
    let board=null,was=null,nets=new Set(),components=new Set(),netMarks=new Map(),componentMarks=new Map(),objectMarks=new Map(),
      distances=new Map(),rooms=new Map(),anchorsKey="",objectAnchorSet=null,itemMeta=null,netCounts=null,componentCounts=null,
      wasSignals=null,wasClasses=null,digestFull=null,digestSets=null;
    const blank=()=>({all:false,nets:new Set(),components:new Set(),ids:new Set(),boxes:[]});
    const partFactKey=p=>partFacts(p)+(p.net?"\u0001"+p.net:"");
    // Non-parts store bare net strings (zero heap wrappers); parts store [ref, factKey, ...nets].
    const itemEntry=item=>{
      if(!item)return null;
      if(item.kind!=="part")return netCounts?(item.net||null):null;
      if(!netCounts&&!item.ref)return null;
      const out=[item.ref||"",netCounts?partFactKey(item):""];
      if(netCounts){
        if(item.net)out.push(item.net);
        const pn=item.pinNets;
        if(pn)for(const k in pn)if(own(pn,k)&&pn[k])out.push(pn[k]);
      }
      return out;
    };
    // Keep per-item net/ref counts when tracking named sets so deleted or renamed items prune cleanly from digest().
    const track=(id,item,fresh,refs,staleNets,staleRefs)=>{
      if(!itemMeta)return;
      const old=itemMeta.get(id);
      if(old){
        if(Array.isArray(old)){
          if(componentCounts&&old[0]){
            const ref=old[0],c=(componentCounts.get(ref)||0)-1;
            if(c>0){componentCounts.set(ref,c);refs?.push(ref);}
            else{componentCounts.delete(ref);staleRefs?.push(ref);}
          }
          if(netCounts)for(let i=2;i<old.length;i++){
            const n=old[i],c=(netCounts.get(n)||0)-1;
            if(c>0)netCounts.set(n,c);
            else{netCounts.delete(n);staleNets?.push(n);}
          }
        }else if(netCounts){
          const c=(netCounts.get(old)||0)-1;
          if(c>0)netCounts.set(old,c);
          else{netCounts.delete(old);staleNets?.push(old);}
        }
      }
      const next=itemEntry(item);
      if(!next){itemMeta.delete(id);return;}
      itemMeta.set(id,next);
      if(Array.isArray(next)){
        if(componentCounts&&next[0]){
          const ref=next[0];
          componentCounts.set(ref,(componentCounts.get(ref)||0)+1);
          components.add(ref);
          refs?.push(ref);
        }
        if(netCounts)for(let i=2;i<next.length;i++){
          const n=next[i];
          netCounts.set(n,(netCounts.get(n)||0)+1);
          if(!nets.has(n)){nets.add(n);fresh?.push(n);}
        }
      }else if(netCounts){
        netCounts.set(next,(netCounts.get(next)||0)+1);
        if(!nets.has(next)){nets.add(next);fresh?.push(next);}
      }
    };
    const refresh=(names,marks,read,out)=>{
      for(const name of names){
        const now=read(name),before=marks.get(name)||"";
        if(now===before)continue;
        if(now)marks.set(name,now);else marks.delete(name);
        out?.add(name);
      }
    };
    const roomsOf=(doc,m)=>{
      const out=new Map();
      for(const room of doc.rooms||[])if(m.roomNames.has(room.name)){
        const b=Array.isArray(room.points)&&room.points.length?A.bounds(room.points):null;
        out.set(room.name,{json:JSON.stringify(room),box:b&&b.every(Number.isFinite)?b:null});
      }
      return out;
    };
    // The objects a side may hold, from the marks of its own time: {nets, components, boxes}, or
    // null when it cannot be told from them.
    function cover(tree,view){
      const leaf=mark=>mark.split("\u0001");
      if(tree.t==="net"||tree.t==="netplan"){
        const out=new Set();
        for(const [name,mark] of view.netMarks){const part=leaf(mark);if((tree.t==="net"?part[0]:part[2])?.[tree.at]==="1"||tree.t==="netplan"&&part[2]?.[tree.at]==="?")out.add(name);}
        return {nets:out};
      }
      if(tree.t==="component"){
        const out=new Set();
        for(const [name,mark] of view.componentMarks)if(mark[tree.at]==="1")out.add(name);
        return {components:out};
      }
      if(tree.t==="box")return {boxes:[tree.box]};
      if(tree.t==="room"){const b=view.rooms.get(tree.name)?.box;return b?{boxes:[b]}:null;}
      if(tree.t==="not"){
        // Outside a set of nets: every other net, "" among them.
        if(tree.arg.t!=="net")return null;
        const inside=cover(tree.arg,view).nets,out=new Set();
        for(const name of view.nets)if(!inside.has(name))out.add(name);
        return {nets:out};
      }
      if(tree.t==="and"){
        // Any one condition bounds the whole: take the narrowest.
        let best=null,least=Infinity;
        for(const arg of tree.args){
          const c=cover(arg,view);if(!c)continue;
          const size=(c.nets?.size||0)+(c.components?.size||0)+(c.boxes?.length||0);
          if(size<least){best=c;least=size;}
        }
        return best;
      }
      if(tree.t==="or"){
        const out={nets:new Set(),components:new Set(),boxes:[]};
        for(const arg of tree.args){
          const c=cover(arg,view);if(!c)return null;
          for(const n of c.nets||[])out.nets.add(n);
          for(const n of c.components||[])out.components.add(n);
          out.boxes.push(...(c.boxes||[]));
        }
        return out;
      }
      return null;
    }
    // Names the objects one version of a changed rule governs; false when only "all" covers them.
    function name(rule,view,doc,out){
      const scoped=rule.sides.filter(s=>!s.all);
      if(!scoped.length)return false;
      let found=null,plain=null;
      for(const s of scoped){
        const c=cover(s.tree,view);
        if(c){found=c;break;}
        if(s.plain)plain??=s;
      }
      if(found){
        for(const n of found.nets||[])out.nets.add(n);
        for(const n of found.components||[])out.components.add(n);
        out.boxes.push(...(found.boxes||[]));
        return true;
      }
      if(!plain)return false;
      for(const item of doc.items||[])if(view.reader.holds(plain,item))out.ids.add(item.id);
      return true;
    }
    // The rules that differ between two readings: changed, added or removed ones, and every rule
    // of a type whose remaining rules changed order (a compiled rule carries its priority, so a
    // reorder normally shows as a change; this is for a rule set where it does not).
    function changedRules(old,now){
      const a=new Map(old.rules.map(r=>[r.id,r])),b=new Map(now.rules.map(r=>[r.id,r]));
      if(a.size!==old.rules.length||b.size!==now.rules.length)return null;
      const ids=new Set();
      for(const [id,r] of a)if(b.get(id)?.json!==r.json)ids.add(id);
      for(const id of b.keys())if(!a.has(id))ids.add(id);
      for(const type of new Set([...old.rules,...now.rules].map(r=>r.type))){
        const order=list=>list.filter(r=>r.type===type&&!ids.has(r.id)).map(r=>r.id).join("\u0001");
        if(order(old.rules)!==order(now.rules))for(const r of [...old.rules,...now.rules])if(r.type===type)ids.add(r.id);
      }
      return {old:old.rules.filter(r=>ids.has(r.id)),now:now.rules.filter(r=>ids.has(r.id))};
    }
    function update(doc,compiled,changes){
      const first=doc!==board;
      board=null;digestFull=null;digestSets=null;
      const m=compiled?.members?.(types);
      if(!m)return {...blank(),all:true,why:"rules"};
      const out=blank();
      let why=first?"first":null,rules=null;
      const everything=(reason,ids)=>{why??=reason;if(ids?.length&&why===reason)rules=[...new Set([...(rules||[]),...ids])];};
      const ids=first?null:changes?.ids;
      const edited=!first&&(!ids||ids.size>0);
      // 1. Rules that changed, as they were: named from the marks held until now.
      let changed=null;
      if(!first){
        changed=was===m?{old:[],now:[]}:changedRules(was,m);
        if(!changed)everything("rules");
        else{
          const view={netMarks,componentMarks,nets,rooms,reader:was};
          for(const r of changed.old)if(!name(r,view,doc,out))everything("rule",[r.id]);
        }
      }
      // 2. What the scopes hold now.
      if(first){nets=new Set();components=new Set();netMarks=new Map();componentMarks=new Map();objectMarks=new Map();distances=new Map();rooms=new Map();anchorsKey="";objectAnchorSet=null;itemMeta=null;netCounts=null;componentCounts=null;wasSignals=null;wasClasses=null;}
      const key=m.objectAnchors.join("\u0001");
      if(first||key!==anchorsKey)objectAnchorSet=m.objectAnchors.length?new Set(m.objectAnchors):null;
      if(ids){
        if(!m.nets){nets=new Set();netMarks=new Map();netCounts=null;}
        if(!m.components){components=new Set();componentMarks=new Map();componentCounts=null;}
        if(!m.nets&&!m.components)itemMeta=null;
        else if(!itemMeta||(m.nets&&!netCounts)){
          itemMeta=new Map();
          netCounts=m.nets?new Map():null;
          componentCounts=m.components?new Map():null;
          if(m.nets){nets=new Set([""]);for(const name of m.netNames||[])nets.add(name);}
          if(m.components)components=new Set();
          for(const item of doc.items||[])if(!ids.has(item.id))track(item.id,item);
          if(m.nets)refresh(nets,netMarks,m.net,out.nets);
          if(m.components)refresh(components,componentMarks,m.component,out.components);
        }else if(m.components&&!componentCounts){
          componentCounts=new Map();components=new Set();
          for(const item of doc.items||[])if(!ids.has(item.id)&&item.kind==="part"&&item.ref){
            componentCounts.set(item.ref,(componentCounts.get(item.ref)||0)+1);
            components.add(item.ref);
          }
          refresh(components,componentMarks,m.component,out.components);
        }
        let part=false,anchor=false;
        const refs=[],fresh=[],staleRefs=[],staleNets=[];
        const signalsChanged=compiled.signals!==wasSignals;
        const classesChanged=compiled.classes!==wasClasses&&!sameMapSets(compiled.classes,wasClasses);
        for(const id of ids){
          if(objectAnchorSet?.has(id))anchor=true;
          const item=changes.items?.get(id);
          const old=itemMeta?.get(id);
          track(id,item,fresh,refs,staleNets,staleRefs);
          if(!item){if(Array.isArray(old))part=true;objectMarks.delete(id);continue;}
          if(item.kind==="part"){
            const next=itemMeta?.get(id);
            if(!Array.isArray(old)||(m.nets&&old[1]!==next?.[1]))part=true;
          }else if(Array.isArray(old))part=true;
          if(m.objects){const mark=m.object(item);if(mark)objectMarks.set(id,mark);else objectMarks.delete(id);}
        }
        if(staleRefs.length)for(const r of staleRefs)if(!componentCounts.has(r)){components.delete(r);componentMarks.delete(r);}
        if(staleNets.length){
          const keep=m.netNames?new Set(m.netNames):null;
          for(const n of staleNets)if(!netCounts.has(n)&&!(keep&&keep.has(n))){nets.delete(n);netMarks.delete(n);}
        }
        // A component's sets follow its own part, which is among the edited items. A part edit can
        // change which nets a set holds (a signal runs through series parts, and a class can follow
        // a signal or a tag); a measured length can change with any edit.
        if(m.components)refresh(refs,componentMarks,m.component,out.components);
        // A net that first appears on an edited object is marked; nothing unedited is on it. The
        // net itself is new to a scope about nets.
        if(m.nets)refresh(fresh,netMarks,m.net,m.netNames?out.nets:null);
        if(m.nets&&ids.size&&(part||m.everyEdit||signalsChanged||classesChanged))refresh(nets,netMarks,m.net,out.nets);
        // A comparison with another object's field follows that object.
        if(m.objects&&(anchor||key!==anchorsKey))for(const item of doc.items||[]){
          if(ids.has(item.id))continue;
          const mark=m.object(item),before=objectMarks.get(item.id)||"";
          if(mark===before)continue;
          if(mark)objectMarks.set(item.id,mark);else objectMarks.delete(item.id);
          out.ids.add(item.id);
        }
      }else{
        nets=m.nets?new Set([""]):new Set();components=new Set();
        itemMeta=m.nets||m.components?new Map():null;netCounts=m.nets?new Map():null;componentCounts=m.components?new Map():null;
        if(itemMeta)for(const i of doc.items||[])track(i.id,i);
        if(m.nets){
          for(const name of m.netNames||[])nets.add(name);
          refresh(nets,netMarks,m.net,first?null:out.nets);
        }else netMarks=new Map();
        if(m.components)refresh(components,componentMarks,m.component,first?null:out.components);else componentMarks=new Map();
        // A net or a designator that no object carries any more has nothing to name.
        for(const name of [...netMarks.keys()])if(!nets.has(name))netMarks.delete(name);
        for(const name of [...componentMarks.keys()])if(!components.has(name))componentMarks.delete(name);
        const marks=new Map();
        if(m.objects)for(const item of doc.items||[]){
          const mark=m.object(item);
          if(mark)marks.set(item.id,mark);
          if(!first&&mark!==(objectMarks.get(item.id)||""))out.ids.add(item.id);
        }
        objectMarks=marks;
      }
      anchorsKey=key;
      // A distance scope holds what lies within its anchor's reach: where the reach was, and where
      // it is now, when the anchor was edited, is another object, or anything else may have changed.
      const reaches=new Map(m.distances.map(d=>[d.key,d]));
      if(!first)for(const d of reaches.values()){
        const before=distances.get(d.key);
        if(!before)continue; // a new rule: named below
        if(ids&&!ids.has(d.anchor)&&before.anchor===d.anchor&&before.box.every((v,k)=>v===d.box[k]))continue;
        out.boxes.push(before.box,d.box);
      }
      distances=reaches;
      // A room scope holds what lies inside the room: its old and its new outline when it changed.
      const roomsNow=roomsOf(doc,m);
      if(!first)for(const name of new Set([...rooms.keys(),...roomsNow.keys()])){
        const a=rooms.get(name),b=roomsNow.get(name);
        if(a?.json===b?.json||!m.roomNames.has(name)||!was.roomNames.has(name))continue;
        if(!a?.box&&!b?.box||a&&!a.box||b&&!b.box){everything("rooms");continue;}
        if(a)out.boxes.push(a.box);
        if(b)out.boxes.push(b.box);
      }
      rooms=roomsNow;
      // 3. Rules that changed, as they are now.
      if(changed){
        const view={netMarks,componentMarks,nets,rooms,reader:m};
        for(const r of changed.now)if(!name(r,view,doc,out))everything("rule",[r.id]);
      }
      // Values kept beside the rule list that hold for every object.
      if(!first&&m.base!==was.base)everything("rule defaults");
      // A rule whose scope cannot be followed makes every change a change for every object.
      if(edited&&m.forced.length)everything("reads other objects",m.forced);
      if(out.boxes.length&&!options.boxes)everything("region");
      board=doc;was=m;wasSignals=compiled.signals??null;wasClasses=compiled.classes??null;
      if(why)return {...blank(),all:true,why,...(rules&&{rules})};
      return out;
    }
    const overlap=(a,b)=>a[0]<=b[2]&&a[2]>=b[0]&&a[1]<=b[3]&&a[3]>=b[1];
    function touches(a,item,box){
      if(!a||a.all)return !!a;
      if(!item)return false;
      if(a.ids.has(item.id))return true;
      if(a.boxes.length&&(!box||a.boxes.some(b=>overlap(b,box))))return true;
      if(item.kind==="part")return a.components.has(item.ref)||a.nets.size>0&&(a.nets.has("")||Object.values(item.pinNets||{}).some(n=>a.nets.has(n)));
      // "" names the objects asked without a net: those that have none, and keepouts.
      return a.nets.has(item.net||"")||!!item.keepout&&a.nets.has("");
    }
    function digest(mode){
      const all=mode!=="sets";
      if(all?digestFull!==null:digestSets!==null)return all?digestFull:digestSets;
      if(!was)return "";
      const byKey=(a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0;
      const text=JSON.stringify([was.rules.map(r=>r.json),was.base,[...netMarks].sort(byKey),[...componentMarks].sort(byKey),
        ...(all?[[...objectMarks].sort(byKey),[...distances.values()].map(d=>[d.key,d.anchor,d.box])]:[]),
        [...rooms].map(([k,v])=>[k,v.json]).sort(byKey)]);
      let h1=2166136261,h2=5381;
      for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);h1=Math.imul(h1^c,16777619);h2=Math.imul(h2,33)^c;}
      const out=(h1>>>0).toString(16).padStart(8,"0")+(h2>>>0).toString(16).padStart(8,"0")+"/"+text.length.toString(36);
      if(all)digestFull=out;else digestSets=out;
      return out;
    }
    return {update,touches,digest};
  }
  // A thread's copper features of a board, made once for its consumers (the certificate store, the pour
  // clearance session): extract()'s copper and holes of one item, with {project, planeHoles: true}, kept
  // while the item is the same object (an edit gives a board mirror a new row) and the board's other inputs
  // are the same (key(k): a change of k, the journal's versions outside the objects, drops every entry).
  // The features are shared: a consumer reads them and keeps what it derives elsewhere.
  function featureTable(){
    let key,stackKeys={};
    const held=new Map(),NONE=Object.freeze([]);
    return Object.freeze({
      key(k){if(k!==key){key=k;held.clear();stackKeys={};}},
      of(doc,defs,item,project){
        const e=held.get(item.id);
        if(e&&e.row===item)return e;
        const g=extract({...doc,items:[item]},defs,{project,planeHoles:true,silk:false,stackKeys});
        const n={row:item,copper:g.copper.length?g.copper:NONE,holes:g.holes.length?g.holes:NONE};
        held.set(item.id,n);
        return n;
      },
      // Entries of items the board no longer has (after many deletes).
      prune(doc){if(held.size<=doc.items.length+1024)return;const ids=new Set(doc.items.map(i=>i.id));for(const id of held.keys())if(!ids.has(id))held.delete(id);},
      size:()=>held.size
    });
  }
  const kit=Object.freeze({featureTable,membership,ruleSubjects,allScope,scopePlans,scopeDiagnostic,extract,copperSubject,padCore,openingFeature,scopeObjects,pairs,gap,boreGap,pieceGap,feature,slotRing,compile,migrate,clearanceGap,clearanceLimit,clearanceMax,needsClearancePairs,clearKey,copperIndex,layerSpan,closestSegments,containsConvex,sideCount,sideA,sideB,thermalTargets,EPS});
  return {kit,defaults,validate,setAside,check,open,rulesFor,make,placeRule,precedence,scopeCopy,presetRuleKey,materializePresetRules,
    create,migrate,normalize,effective,drc,shortFindings,unroutedFindings,netLengths,staleTeardrops,fillPieces,
    query,resolver,sizeVia:A.preferredViaSize,netClasses,diffPairs,matchedGroups,detectDiffPairs,stored,store,neckLength,NECK_DEFAULT,
    compiled:compiledRules,outsideReads,sameOutsideReads,reportInput,modulesFor,/* hs-xsignals */isXsScope:XS_SCOPE,topologyChecked:[...TOPO_CHECKED],
    expansion,expansionResolver,maskRuleResolver,fromAltium,sourceLayerOf,sourceReport,replaceWithSource,adoptSourcePours,sourceCheckSelection,checkSelected,checkMode,OPT_IN,NET_WIDE,NET_SCOPED_TYPES,BATCH_ONLY,itemNetIndex,updateNetIndex,violationNets,expandNetClosure,netSubDocument,describe,constraintText,constraintLabel,sentence,scopeQuery,layerLabel,scopeCoverage,
    clearanceKinds:CLEAR_KINDS.map(([k,label])=>({key:k,label})),clearanceKey:clearKey,clearanceGap,clearanceMax,clearanceRoute,
    types:TYPES,categories:CATEGORIES,scopeKinds:SCOPE_KINDS,checkedTypes:[...CHECKED],RULE_READS,rulesReadingKinds,featuresOf,DEFAULT_RULE_SET,ruleSetOf,ruleActive,
    units:{parse:parseLength,format:formatLength,formatValue,value:lengthValue,initial:initialUnit,remember:rememberUnit}};
})();
// The project rule book (project-rules.js) is the store a board's rules come from, and the signal model
// (signals.js) holds its classes and pairs; the browser loads them with this (lazy.js WaffleRules), CommonJS
// loaders (tests, tools) load them here.
// @ts-ignore: CommonJS only
if(typeof module!=="undefined"&&typeof require==="function")for(const [g,f] of [["WaffleDesignQueryRecord","../../kernel/records/design-query-record.js"],["WaffleNetIntent","../insights/net-intent.js"],["WaffleSignals","../../kernel/model/signals.js"],["WaffleProjectRules","../../kernel/records/project-rules.js"]])if(!globalThis[g])require(f);
