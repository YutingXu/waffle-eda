"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
if (!globalThis.WaffleGeometryMaterial && typeof require === "function") require("../../kernel/geometry/geometry-material.js");
// Design rules for PCB layouts: the stored rule set, the rule engine shared by
// the Rules and Constraints Editor (rules-editor.js), the Design Rule Check panel (drc.js) and the
// MCP board runner, and a query API for routers and exporters.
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
  const fail=message=>{throw A.units.refusal(message,{quiet:true});}; // a refusal: the caller shows the reason
  const now=()=>globalThis.performance?.now?performance.now():Date.now();
  function setOwn(o,k,v){Object.defineProperty(o,k,{value:v,enumerable:true,writable:true,configurable:true});return v;}
  const newId=()=>globalThis.Waffle.id();

  // ---------------------------------------------------------------- units
  const unitOf=u=>u==="mil"?"mil":"mm";
  const TO_MM={mm:1,mil:MIL,mils:MIL,th:MIL,thou:MIL,in:25.4,inch:25.4,inches:25.4,um:.001,"µm":.001,"μm":.001,cm:10};
  // Bare numbers are read in `unit`; an explicit suffix wins. Returns mm or NaN.
  const parseLength=(text,unit="mm")=>A.units.parse(text,unit);
  function lengthValue(mm,unit){const u=unitOf(unit);return Number((u==="mil"?mm/MIL:mm).toFixed(u==="mil"?3:4))+0;}
  function formatLength(mm,unit,compact){
    if(mm==null||!Number.isFinite(mm))return "—";
    return lengthValue(mm,unit)+(compact?"":" ")+unitOf(unit);
  }
  function formatValue(value,unit,customUnit,compact){
    if(customUnit!=null){
      if(value==null||!Number.isFinite(+value))return "—";
      return String(Math.round((+value)*100)/100)+(compact||/^[°%]|^$/.test(customUnit)?"":" ")+customUnit;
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
      if(typeof v!=="number"||!Number.isFinite(v)||v<=0||v>MAX_LENGTH)throw A.units.refusal([title+" must be greater than zero and at most ",MAX_LENGTH,"."]);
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
  const VIA_PLACEMENT=[["close","Close to pad (follow rules)"],["centered","Centred between pads"]];
  const WIDTH_LAYER_VALUES={widthMin:"min",widthPreferred:"preferred",widthMax:"max"};
  const WIDTH_LAYER_KEYS=Object.keys(WIDTH_LAYER_VALUES);
  const PAIR_KEYS=[...WIDTH_LAYER_KEYS,"gapMin","gapPreferred","gapMax"];
  // Polygon Connect Style. "polygon" defers to each polygon's own Connect Style;
  // "auto" is the smart per-pad choice made by WafflePolygonPour.
  const CONNECT=[["auto","Auto (smart)"],["relief","Relief Connect"],["direct","Direct Connect"],["none","No Connect"],["polygon","As set on the polygon"]];
  const CONNECT_KINDS=Object.freeze([["th","Through-hole pads"],["smd","SMD pads"],["via","Vias"]]);
  const CONNECT_KEYS=Object.freeze(["style","conductorWidth","entries","angle","airGap"]);
  // Clearance object-kind matrix, as Altium's Clearance rule: an optional sparse map of
  // "kindA-kindB" (kinds in this order, A not after B) to a gap in mm. A missing cell, or
  // no matrix at all (the default "single value for all" mode), uses the rule's gap.
  // Hole cells are checked only where set: a plated hole lies inside its own pad copper. (Copper across a bore is a
  // finding without one: WaffleResolvedLand.bores.)
  const CLEAR_KINDS=Object.freeze([["track","Track"],["arc","Arc"],["smd","SMD Pad"],["th","TH Pad"],["via","Via"],["fill","Fill"],["poly","Polygon"],["region","Region"],["text","Text"],["hole","Hole"]]);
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
  // The gap a pour keeps from the wall of the hole of a pad or via `p` where no land covers it. A plated wall is a hole and
  // copper of that object: the greater of the hole's cell and the object's own holds, never less than either, as in KiCad's
  // fills and those that Altium boards store around such pads. An unplated hole asks the gap to holes alone, in both.
  const wallGap=(r,p)=>Math.max(clearanceGap(r,"poly","hole"),p.plated!==false?clearanceGap(r,"poly",p.kind==="via"?"via":"th"):0);
  // What a Clearance rule's scopes read of a feature: a component's via (extract) is a via to them, as it is to a pour.
  const clearanceSubject=o=>o.asVia??o;
  // Largest gap a rule can ask for (broad-phase reach).
  const clearanceMax=r=>{let g=r.gap;if(r.objects)for(const k in r.objects)if(r.objects[k]>g)g=r.objects[k];return g;};
  // The least that Clearance rules ask of each pair of objects: {gap, objects, ignoreFootprintPadPairs}, for the rule `top`
  // of them that the others lower. A gap of nothing is no limit to hold others to, but where top itself asks nothing it
  // still does. Hole cells hold only where top has them, and an exemption where every rule has it.
  function leastClearance(rules,top=rules[0]){
    const at=(r,key)=>own(r.objects||{},key)?r.objects[key]:r.gap,none=key=>!!top&&at(top,key)===0;
    const least=values=>{const some=values.filter(v=>v>0);return some.length?Math.min(...some):0;};
    const gap=top?.gap===0?0:least(rules.map(r=>r.gap)),objects={};
    for(const key of new Set(rules.flatMap(r=>Object.keys(r.objects||{})))){
      const hole=key.endsWith("-hole");
      if(hole&&!own(top?.objects||{},key))continue;
      const v=none(key)?0:least(hole?rules.filter(r=>own(r.objects||{},key)).map(r=>r.objects[key]):rules.map(r=>at(r,key)));
      if(hole||Math.abs(v-gap)>1e-6)objects[key]=v;
    }
    return {gap,objects:Object.keys(objects).length?objects:null,ignoreFootprintPadPairs:rules.every(r=>r.ignoreFootprintPadPairs===true)};
  }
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
  // unit: what a number counts, shown in its field, after its value and in get_rule (MCP); the caption does not carry it, nor what
  // help says of its values. A length has none: it is shown in the board's unit.
  const I=(key,label,def,min=1,max=500,unit="")=>({key,label,kind:"integer",min,max,def,...(unit?{unit}:null)});
  const P=(key,label,def,o)=>({key,label,kind:"ps",unit:"ps",def,...o});
  const B=(key,label,def)=>({key,label,kind:"bool",def});
  const TYPES={
    clearance:{poured:false,pourCheck:true,reads:["*"],category:"Electrical",title:"Clearance",altium:"Clearance",two:true,
      help:"Minimum edge-to-edge gap between copper objects of different nets on a shared copper layer. The object-kind matrix sets a different gap for each pair of object kinds (track, SMD pad, via, hole and so on); cells left empty use the minimum clearance. Copper of any net across a back-drill or an unplated hole without a land is always reported.",
      fields:[L("gap","Minimum clearance",.2),{...B("ignoreFootprintPadPairs","Ignore pad-to-pad clearance within a footprint",false),optional:true,omitNull:true,def:null},{key:"objects",label:"Object clearances",kind:"clearanceMatrix",def:null,optional:true,omitNull:true}]},
    // Same-net clearance (same-net-clearance.js): non-touching copper on the same net.
    sameNetClearance:{poured:false,category:"Electrical",title:"Same-Net Clearance",altium:"SameNetClearance",two:true,reads:["track","arc","via","pad","part","graphic"],
      help:"Minimum edge-to-edge gap between non-touching copper objects of the same net on a shared copper layer. Connected objects (zero gap) are allowed; near-misses closer than the clearance are reported.",
      fields:[L("gap","Minimum same-net clearance",.15),{...B("ignoreFootprintPadPairs","Ignore pad-to-pad clearance within a footprint (default: Yes)",true),optional:true,omitNull:true,def:null},{...B("checkSameTrack","Check non-adjacent segments of the same track (default: Yes)",true),optional:true,omitNull:true,def:null},{key:"objects",label:"Object clearances",kind:"clearanceMatrix",def:null,optional:true,omitNull:true}]},
    // Z-axis clearance (z-clearance.js): rigid-flex and HDI copper across the dielectric.
    zClearance:{poured:r=>r.pours===true&&"features",reads:["*"],category:"Electrical",title:"Z-Axis Clearance",altium:"ZAxisClearance",
      help:"Minimum 3D distance between copper of different nets on two copper layers, through the dielectric of the layer stack: the gap across the board and the dielectric between the layers taken together. For rigid-flex and HDI stacks with thin dielectrics. Checks tracks, SMD pads and copper regions (vias and through-hole pads span their layers and are covered by Clearance); with Include polygon pours, also poured copper against other nets' copper on the other layer. View → Overlays → Z-axis clearance overlay shows the violations.",
      fields:[L("gap","Minimum Z-axis clearance",.1),B("adjacentOnly","Adjacent copper layers only",true),{...B("pours","Include polygon pours",false),optional:true,omitNull:true}]},
    short:{poured:()=>"nets",pourCheck:true,reads:["*"],category:"Electrical",title:"Short-Circuit",altium:"ShortCircuit",two:true,
      help:"Reports copper that joins different nets. Uses the board connectivity graph.",fields:[{key:"allowed",label:"Allow short circuit",kind:"bool",def:false}]},
    // Current capacity (ipc2152.js): IPC-2152 current of tracks, pads (necks) and via barrels against an allowed temperature rise.
    currentCapacity:{poured:()=>"board",dragPours:true,reads:["*"],category:"Electrical",title:"Current Capacity",altium:"CurrentCapacity",help:"Each track segment, pad and via barrel of the nets in scope must carry the net's current within the allowed temperature rise: IPC-2152 (universal chart with copper-weight, board-thickness, plane and conductivity modifiers from the stack-up), the Brooks & Adam fit, or IPC-2221 for comparison. The current is the rule's own, else Net currents or Class currents; or the current the PDN analyser found for each object (Tools › PDN analyser). Vias use the plated barrel cross-section. Each conductor is treated as isolated: the temperature rise map in Tools › Thermal analysis shows the board as a whole.",
      fields:[{key:"current",label:"Required current",kind:"amps",unit:"A",def:0,help:"0 uses the net's own current or its class's, where one is set."},I("maxRise","Allowed temperature rise",10,1,100,"°C"),C("method","Method",[["ipc2152","IPC-2152 chart + modifiers"],["brooksAdam","IPC-2152 (Brooks & Adam fit)"],["ipc2221","IPC-2221 (legacy)"]],"ipc2152"),
        C("source","Current",[["rule","Required current"],["pdn","PDN analyser currents"],["both","Larger of the two"]],"rule"),B("checkVias","Check via barrels",true),B("checkPads","Check pads (necks)",true),I("plating","Via plating",25,5,100,"µm")]},
    // Creepage and clearance by working voltage (creepage.js): IEC 62368-1, IEC 60664-1 or IPC-2221B tables.
    creepage:{poured:()=>"features",reads:["*"],category:"Electrical",title:"Creepage Distance",altium:"CreepageByVoltage",two:true,
      help:"Copper of nets at different working voltages keeps the clearance and creepage the standard asks for them. Voltages are the ones you confirmed: a tag with a Voltage parameter or a voltage name (400V, Mains), or a signal confirmed as a rail; grounds count as 0 V, and nets without a confirmed voltage as 0 V unless set otherwise. Mains is reinforced from other circuits, basic to mains and to earth; other circuits from the check voltage are functional, at basic values. Creepage is the surface path: the straight gap unless a board cutout at least the groove width wide lies in the way. Inner layers have no clearance requirement and use pollution degree 1. Voltages known only from names, power ports and connectors are design insights instead.",
      fields:[C("standard","Standard",[["iec62368","IEC 62368-1"],["iec60664","IEC 60664-1"],["ipc2221b","IPC-2221B"]],"iec62368"),C("pollution","Pollution degree",[[1,"1"],[2,"2"],[3,"3"]],2),
        C("material","Material group",[["I","I (CTI 600 and above)"],["II","II (CTI 400 to 600)"],["IIIa","IIIa (CTI 175 to 400)"],["IIIb","IIIb (CTI 100 to 175)"]],"IIIb"),
        C("overvoltage","Overvoltage category",[["I","I"],["II","II"],["III","III"],["IV","IV"]],"II"),C("mainsInsulation","Mains to other circuits",[["reinforced","Reinforced"],["basic","Basic"]],"reinforced"),
        C("functional","Other circuits",[["basic","Basic insulation values"],["off","Not checked"]],"basic"),B("detectMains","Detect mains nets",true),
        I("mainsVoltage","Mains voltage when not named",250,1,1000,"V RMS"),I("threshold","Check from",30,1,1000,"V"),
        C("ipcClass","IPC-2221B external conductors",[["B2","B2 uncoated, up to 3050 m"],["B3","B3 uncoated, over 3050 m"],["B4","B4 permanent polymer coating"],["A5","A5 conformal coating"]],"B2"),
        C("unknown","Nets without a confirmed voltage",[["zero","Checked at 0 V"],["skip","Not checked"]],"zero")]},
    supplyNets:{poured:false,reads:["*"],category:"Signal Integrity",title:"Supply Nets",altium:"SupplyNets",help:"Supply voltage used by the signal integrity check for the nets in scope.",
      fields:[{key:"voltage",label:"Supply voltage",kind:"volts",unit:"V",def:0}]},
    modifiedPolygon:{poured:()=>"board",reads:["*"],category:"Electrical",title:"Modified Polygon",altium:"UnpouredPolygon",help:"Checks whether polygons are shelved or require a repour. The batch check uses each polygon's stored fill and dependencies.",
      fields:[B("allowModified","Allow modified polygons",false),B("allowShelved","Allow shelved polygons",false)]},
    fabricationTestpoint:{poured:false,category:"Manufacturing",title:"Fabrication Testpoint Style",altium:"FabricationTestpoint",reads:["via","pad","part"],help:"Checks assigned fabrication probes on the selected board sides. Circular land diameters and drill sizes use the board geometry. Preferred sizes describe the intended probe geometry.",
      fields:[L("minSize","Minimum diameter",0),L("preferredSize","Preferred diameter",null,{optional:true,info:true}),L("maxSize","Maximum diameter",null,{optional:true}),
        L("minHole","Minimum drill",0),L("preferredHole","Preferred drill",null,{optional:true,info:true}),L("maxHole","Maximum drill",null,{optional:true}),
        B("allowTop","Allow top-side probes",true),B("allowBottom","Allow bottom-side probes",true)],ranges:[["minSize","maxSize"],["minHole","maxHole"]]},
    fabricationTestpointUsage:{poured:false,category:"Manufacturing",title:"Fabrication Testpoint Usage",altium:"FabricationTestpointUsage",reads:["via","pad","part","track"],help:"Requires each net in scope to have assigned fabrication testpoints on the allowed board sides. Assign probes in Tools › Testpoint manager….",
      fields:[B("required","Require fabrication testpoint",true),I("minCount","Minimum testpoints per net",1,0,100),B("allowTop","Allow top side",true),B("allowBottom","Allow bottom side",true),B("singleSided","All testpoints on one side",false)]},
    assemblyTestpoint:{poured:false,category:"Manufacturing",title:"Assembly Testpoint Style",altium:"AssemblyTestpoint",reads:["via","pad","part"],help:"Checks assigned assembly (ICT) testpoints on the selected board sides for land diameter, drill size, grid alignment and probe-to-probe clearance.",
      fields:[L("minSize","Minimum diameter",0),L("preferredSize","Preferred diameter",null,{optional:true,info:true}),L("maxSize","Maximum diameter",null,{optional:true}),
        L("minHole","Minimum drill",0),L("preferredHole","Preferred drill",null,{optional:true,info:true}),L("maxHole","Maximum drill",null,{optional:true}),
        L("grid","Probe grid",0),L("clearance","Min probe-to-probe clearance",0),
        B("allowTop","Allow top-side probes",true),B("allowBottom","Allow bottom-side probes",true)],ranges:[["minSize","maxSize"],["minHole","maxHole"]]},
    assemblyTestpointUsage:{poured:false,category:"Manufacturing",title:"Assembly Testpoint Usage",altium:"AssemblyTestpointUsage",reads:["via","pad","part","track"],help:"Requires each net in scope to have assigned assembly testpoints on the allowed board sides. Assign probes in Tools › Testpoint manager….",
      fields:[B("required","Require assembly testpoint",true),I("minCount","Minimum testpoints per net",1,0,100),B("allowTop","Allow top side",true),B("allowBottom","Allow bottom side",true)]},
    componentHeight:{poured:false,reads:["*"],category:"Placement",title:"Height",altium:"Height",help:"Checks how high a component stands above the board face: its 3D body, a STEP model by its shape as placed, or without one its component height. Preferred height only draws components that have neither; they are named as not checked.",
      fields:[L("min","Minimum height",0),L("preferred","Preferred height",null,{optional:true,info:true}),L("max","Maximum height",null,{optional:true,upper:MAX_ALTIUM_LENGTH})],ranges:[["min","preferred","max"]]},
    unrouted:{poured:()=>"nets",reads:["*"],category:"Electrical",title:"Un-Routed Net",altium:"UnRoutedNet",
      help:"Reports connections of a net that copper does not join yet.",fields:[]},
    width:{poured:r=>!!r.impedanceProfile&&"features",reads:["*"],category:"Routing",title:"Width",altium:"Width",help:"Track width limits. The tracks of a differential pair follow its Differential Pairs Routing rule instead, unless that is Waffle's unchanged default. The preferred width is used by routing tools and is not checked. With an impedance profile, each layer's min, preferred and max width come from the profile and its tolerance.",
      fields:[PROFILE(["single","cpw"]),L("min","Min width",.15),L("preferred","Preferred width",null,{optional:true,info:true}),L("max","Max width",null,{optional:true,upper:MAX_ALTIUM_LENGTH}),NECK,{key:"layers",label:"Per-layer values",kind:"layerTable",keys:WIDTH_LAYER_KEYS,def:null,optional:true,omitNull:true}],ranges:[["min","preferred","max"]]},
    routingTopology:{poured:false,reads:["*"],category:"Routing",title:"Routing Topology",altium:"RoutingTopology",help:"Connection pattern of the net. Shortest, Horizontal and Vertical steer the ratsnest and routers only. Daisy chains, Fly-by, T-branch and Starburst are checked on the routed copper: stubs off the trunk up to the max stub length, the load order (Design › Constraint manager › Topology sets a custom order and the source), and T-branch / Starburst arms balanced within the branch tolerance.",
      fields:[C("topology","Topology",TOPOLOGY,"shortest"),L("maxStub","Max stub length",null,{optional:true,omitNull:true}),L("branchTolerance","Branch length tolerance",null,{optional:true,omitNull:true})]},
    routingPriority:{poured:false,reads:["*"],category:"Routing",title:"Routing Priority",altium:"RoutingPriority",help:"Order in which automatic routing handles nets. 100 is routed first.",
      fields:[{key:"value",label:"Routing priority",kind:"integer",min:0,max:100,def:0}]},
    routingLayers:{poured:false,reads:["*"],category:"Routing",title:"Routing Layers",altium:"RoutingLayers",help:"Copper layers that tracks of matching nets may use.",
      fields:[{key:"excluded",label:"Allowed layers",kind:"layers",def:[]}]},
    routingCorners:{poured:false,reads:["*"],category:"Routing",title:"Routing Corners",altium:"RoutingCorners",help:"Corner style and setback used by routing tools. Stored only.",
      fields:[C("style","Style",CORNERS,"45"),L("setbackMin","Min setback",2.54),L("setbackMax","Max setback",2.54)],ranges:[["setbackMin","setbackMax"]]},
    viaStyle:{poured:false,reads:["*"],category:"Routing",title:"Routing Via Style",altium:"RoutingVias",help:"Via diameter and hole limits. Preferred values are used when placing vias.",
      fields:[L("diameterMin","Min via diameter",null,{optional:true}),L("diameterPreferred","Preferred via diameter",null,{optional:true,info:true}),L("diameterMax","Max via diameter",null,{optional:true}),
        L("holeMin","Min via hole",.3,{optional:true}),L("holePreferred","Preferred via hole",null,{optional:true,info:true}),L("holeMax","Max via hole",null,{optional:true})],
      ranges:[["diameterMin","diameterPreferred","diameterMax"],["holeMin","holePreferred","holeMax"]]},
    viaCount:{poured:false,category:"Routing",title:"Via Count",altium:"ViaCount",reads:["via"],help:"Maximum number of vias permitted on each net in scope.",
      fields:[I("max","Max vias per net",2,0,10000)]},
    fanoutControl:{poured:false,reads:["*"],category:"Routing",title:"Fanout Control",altium:"FanoutControl",help:"Fanout style for surface-mount pads, chosen by component package. Stored for fanout tools.",
      fields:[C("package","Package",PACKAGES,"default"),C("style","Fanout style",FANOUT_STYLE,"auto"),C("direction","Fanout direction",FANOUT_DIRECTION,"alternating"),C("viaPlacement","Via placement (BGA)",VIA_PLACEMENT,"close")]},
    diffPairsRouting:{poured:r=>!!r.impedanceProfile&&"features",reads:["*"],category:"Routing",title:"Differential Pairs Routing",altium:"DiffPairsRouting",help:"Width and gap of differential pair tracks and the longest uncoupled run. The min gap of a rule imported from Altium is checked only where no Clearance rule applies: a Clearance rule holds the space between the two nets, as in Altium. Layer rows override the rule values. With an impedance profile, width and gap per layer come from the profile and its tolerance.",
      fields:[PROFILE(["diff","cpw-diff"]),L("widthMin","Min width",.1),L("widthPreferred","Preferred width",.15,{optional:true,info:true}),L("widthMax","Max width",.3,{optional:true,upper:MAX_ALTIUM_LENGTH}),
        L("gapMin","Min gap",.1),L("gapPreferred","Preferred gap",.15,{optional:true,info:true}),L("gapMax","Max gap",.3),
        L("maxUncoupled","Max uncoupled length",6.35,{optional:true}),NECK,{key:"layers",label:"Per-layer values",kind:"layerTable",keys:PAIR_KEYS,def:{}}],
      ranges:[["widthMin","widthPreferred","widthMax"],["gapMin","gapPreferred","gapMax"]]},
    solderMask:{poured:false,reads:["*"],category:"Mask",title:"Solder Mask Expansion",altium:"SolderMaskExpansion",help:"Mask opening growth beyond each pad edge. Negative values shrink the opening.",
      fields:[L("expansion","Expansion",DEFAULT_SOLDER,{signed:true}),{...B("tentTop","Tent top",false),optional:true,omitNull:true,def:null},{...B("tentBottom","Tent bottom",false),optional:true,omitNull:true,def:null}]},
    pasteMask:{poured:false,reads:["*"],category:"Mask",title:"Paste Mask Expansion",altium:"PasteMaskExpansion",help:"Paste stencil opening growth beyond each pad edge. Negative values shrink the opening.",
      fields:[L("expansion","Expansion",0,{signed:true})]},
    solderMaskSliver:{poured:false,category:"Mask",title:"Minimum Solder Mask Sliver",altium:"MinimumSolderMaskSliver",reads:["pad","via","part"],help:"Minimum solder mask web between adjacent solder mask openings on the same board side. Bridged openings (gang relief) are ignored unless Flag bridged openings is enabled.",
      fields:[L("min","Minimum solder mask sliver",.1),{...B("includeVias","Include untented vias",true),optional:true,omitNull:true,def:null},{...B("flagBridged","Flag bridged openings (gang relief)",false),optional:true,omitNull:true,def:null}]},
    smtToCorner:{poured:false,category:"Manufacturing",title:"SMD To Corner",altium:"SMDToCorner",reads:["track","part","pad"],help:"Minimum (and optional maximum) straight track exit length from an SMD pad edge before the first bend.",
      fields:[L("min","Min distance to corner",.125),L("max","Max distance to corner",null,{optional:true})],ranges:[["min","max"]]},
    smtToPlane:{poured:false,category:"Manufacturing",title:"SMD To Plane",altium:"SMDToPlane",reads:["track","via","part","pad"],help:"Maximum routed or direct distance from an SMD pad to a via connecting it to a plane on the same net.",
      fields:[L("max","Max distance to plane via",2.54)]},
    smtNeckDown:{poured:false,category:"Manufacturing",title:"SMD Neck-Down",altium:"SMDNeckDown",reads:["track","part","pad"],help:"Allowed track width entering an SMD pad expressed as a percentage of the pad width.",
      fields:[I("minPercent","Min neck-down",50,1,100,"%"),I("maxPercent","Max track-to-pad width",100,1,500,"%")],ranges:[["minPercent","maxPercent"]]},
    acuteAngle:{poured:false,category:"Manufacturing",title:"Acute Angle",altium:"AcuteAngle",reads:["track"],help:"Minimum permitted angle between consecutive track segments or intersecting tracks of the same net and layer. Angles below the threshold form etch acid traps.",
      fields:[I("minAngle","Minimum angle",90,1,179,"°")]},
    viasUnderSmd:{poured:false,category:"Manufacturing",title:"Vias Under SMD",altium:"ViasUnderSMD",reads:["via","part","pad"],help:"Controls whether vias may be placed inside surface-mount (SMD) pads. Unfilled vias under SMD pads can wick solder during reflow; filled and capped (IPC-4761 Type V–VII) vias can be allowed separately.",
      fields:[B("allowed","Allow vias under SMD pads",false),B("allowFilled","Allow filled and capped vias (IPC-4761 V–VII)",true)]},
    polygonConnect:{poured:()=>"board",reads:["*"],category:"Plane",title:"Polygon Connect Style",altium:"PolygonConnect",
      help:"How a polygon pour joins pads and vias of its own net. Relief adds thermal spokes across an air gap; Direct pours over the pad; No Connect clears it. Auto (smart) decides per pad: vias, exposed pads and power or high-current pads connect directly; small passives (0201–0805) and through-hole pads get reliefs whose spokes are sized for the net current. As set on the polygon uses each polygon's connect style. Rows for through-hole pads, SMD pads and vias override the rule values.",
      fields:[C("style","Connect style",CONNECT,"polygon"),L("conductorWidth","Conductor width",.254),C("entries","Conductors",[[2,"2"],[4,"4"]],4),C("angle","Angle",[[90,"90°"],[45,"45°"]],90),
        L("airGap","Air gap",.254),{key:"minEntries",label:"Minimum connected spokes",kind:"integer",min:0,max:4,def:2},
        L("powerWidth","Auto: power net at preferred width",.5),I("tempRise","Auto: temperature rise",10,1,100,"°C"),
        {key:"kinds",label:"Per object kind",kind:"connectTable",def:{}}]},
    annularRing:{poured:false,reads:["*"],category:"Manufacturing",title:"Minimum Annular Ring",altium:"MinimumAnnularRing",help:"Copper remaining around plated holes in vias and pads.",fields:[L("min","Minimum annular ring",.1)]},
    holeSize:{poured:false,reads:["*"],category:"Manufacturing",title:"Hole Size",altium:"HoleSize",help:"Drill diameter limits for vias and pads.",
      fields:[L("min","Min hole size",.025),L("max","Max hole size",6.35,{optional:true})],ranges:[["min","max"]]},
    holeToHole:{poured:false,reads:["*"],category:"Manufacturing",title:"Hole To Hole Clearance",altium:"HoleToHoleClearance",help:"Edge-to-edge gap between drilled holes, whatever their nets.",fields:[L("gap","Hole to hole clearance",.254),{...B("allowStackedMicrovias","Allow stacked microvias",true),optional:true,omitNull:true,def:null}]},
    // hdi-rules: drill pairs and HDI vias (viastack.js WaffleViaStack.hdi.drc; Design › HDI via setup…).
    layerPairs:{poured:false,reads:["*"],category:"Manufacturing",title:"Layer Pairs",altium:"LayerPairs",help:"Via spans must be drill pairs of the layer stack (Layer stack manager › Via types) and, with an HDI build-up, spans its lamination sequence can drill.",fields:[B("enforce","Enforce layer pairs settings",true)]},
    hdiVias:{poured:false,reads:["*"],category:"Manufacturing",title:"HDI Vias",altium:"HDIVias",help:"Aspect ratio of mechanical and laser vias from the layer stack, stacked microvia count, staggered microvia pitch, skip and controlled-depth vias, and via-in-pad filling (IPC-4761 Type V–VII).",
      fields:[C("maxAspect","Max aspect ratio",[[6,"6:1"],[8,"8:1"],[10,"10:1"],[12,"12:1"],[15,"15:1"],[20,"20:1"]],10),C("microviaAspect","Max microvia aspect ratio",[[.5,"0.5:1"],[.6,"0.6:1"],[.75,"0.75:1"],[.8,"0.8:1"],[1,"1:1"],[1.2,"1.2:1"]],1),
        I("maxStacked","Max stacked microvias",2,1,12),L("minStagger","Min staggered microvia pitch",.25),B("requireFill","Via-in-pad must be filled (IPC-4761 V–VII)",true),B("allowSkip","Allow skip vias",true),B("allowDepth","Allow controlled-depth blind vias",false)]},
    boardOutlineClearance:{poured:false,pourCheck:true,reads:["*","legend"],category:"Manufacturing",title:"Board Outline Clearance",altium:"BoardOutlineClearance",
      help:"Gap to the board edge, including cutouts. Objects outside the board or inside a cutout measure 0. Checks copper by default. Altium board outline rules can also include overlay ink.",
      fields:[L("gap","Board outline clearance",.25),{...B("includeOverlay","Include overlay ink",false),optional:true,omitNull:true,def:null}]},
    silkToMask:{poured:false,reads:["silk","legend","openings"],category:"Manufacturing",title:"Silk To Solder Mask Clearance",altium:"SilkToSolderMaskClearance",help:"Gap from printed overlay artwork to either the pad mask opening or the exposed pad copper on the same side.",fields:[L("gap","Silk to mask clearance",.1),{...B("exposedCopper","Measure to exposed copper",false),optional:true,omitNull:true,def:null}]},
    silkToSilk:{poured:false,reads:["silk"],category:"Manufacturing",title:"Silk To Silk Clearance",altium:"SilkToSilkClearance",help:"Gap between overlay lines of different components. Overlay text is not checked.",fields:[L("gap","Silk to silk clearance",.1)]},
    length:{poured:false,reads:["*"],category:"High Speed",title:"Length",altium:"Length",help:"Routed length of each net: track lengths plus via heights when the board thickness is known.",
      fields:[L("min","Min length",0),L("max","Max length",100,{optional:true,upper:MAX_ALTIUM_LENGTH})],ranges:[["min","max"]]},
    matchedLengths:{poured:false,reads:["*"],category:"High Speed",title:"Matched Lengths",altium:"MatchedLengths",help:"Nets in scope must be within the tolerance of the longest net in the group. Scope it to a net class or differential pair class.",
      fields:[L("tolerance","Tolerance",.254),{key:"withinPair",label:"Check pairs within the pair (intra-pair skew)",kind:"bool",def:false},L("pairTolerance","Intra-pair tolerance",.127)]},
    returnPathVia:{poured:()=>"layers",reads:["*"],category:"High Speed",title:"Return Path Vias",altium:"ReturnPathVias",two:true,
      help:"Signal vias (first scope) that change reference planes need a via of a reference net (second scope; All means the ground nets) within the distance. Tools → Via stitching → Return path vias… adds the missing ones.",
      fields:[L("distance","Max distance to a return via",1)]},
    delay:{poured:false,reads:["*"],category:"High Speed",title:"Propagation Delay",altium:"PropagationDelay",help:"Propagation delay of each net in picoseconds, from the layer stack: per-layer effective dielectric constant for tracks, vias as barrel plus pad capacitance. Allegro Propagation Delay.",
      fields:[P("min","Min delay",0),P("max","Max delay",null,{optional:true})],ranges:[["min","max"]]},
    matchedDelays:{poured:false,reads:["*"],category:"High Speed",title:"Matched Delays",altium:"MatchedDelays",help:"Nets in scope must arrive within the tolerance of the slowest net in the group; pairs within the pair tolerance of each other (phase). Allegro Relative Propagation Delay.",
      fields:[P("tolerance","Tolerance",5),{key:"withinPair",label:"Check pairs within the pair (phase skew)",kind:"bool",def:false},P("pairTolerance","Intra-pair tolerance",1)]},
    relativeDelay:{poured:false,reads:["*"],category:"High Speed",title:"Relative Delay",altium:"RelativeDelay",two:true,help:"Propagation delay of signals in the first scope relative to a reference class in the second scope. The difference must stay between the min and the max offset. Use for DDR address/command or data lanes relative to clock.",
      fields:[P("minOffset","Min offset",-25,{signed:true}),P("maxOffset","Max offset",25,{signed:true}),
        C("reference","Reference delay",[["max","Slowest in reference class"],["min","Fastest in reference class"],["mean","Average of reference class"]],"max")],
      ranges:[["minOffset","maxOffset"]]},
    // hs-rules: Parallel Segment (parallel-segment.js) and Return Path (return-path.js).
    parallelSegment:{poured:false,reads:["*"],category:"High Speed",title:"Parallel Segment",altium:"ParallelSegment",two:true,help:"Crosstalk screening: track segments of different nets (first and second scope) that run parallel closer than the parallel gap may do so for at most the parallel limit. Same layer, or broadside on adjacent copper layers. Per segment pair, or summed per net pair. Not a simulation: Tools › Signal integrity estimates the coupled noise.",
      fields:[L("gap","Parallel gap",.25),L("limit","Parallel limit",5),C("layers","Layer checking",[["same","Same layer"],["adjacent","Adjacent layers"],["both","Same and adjacent layers"]],"same"),B("accumulate","Sum per net pair",false)]},
    returnPath:{poured:()=>"board",reads:["*"],category:"High Speed",title:"Return Path",altium:"ReturnPath",help:"Reference plane continuity under high-speed tracks, from the layer stack and the copper on the reference layers: voids and gaps under the track, crossings of a plane split, and layer changes whose references differ without a stitching via (same reference net) or stitching capacitor (different nets) nearby. Each violation suggests a fix.",
      fields:[B("voids","Voids under the track",true),B("splits","Plane split crossings",true),B("layerChange","Layer changes need stitching",true),L("distance","Max distance to a stitching via",1),L("capDistance","Max distance to a stitching capacitor",5),L("minVoid","Ignore voids shorter than",.1)]},
    viaStub:{poured:()=>"board",reads:["*"],category:"High Speed",title:"Max Via Stub Length",altium:"MaxViaStubLength",help:"Unused via barrel beyond the first or last copper layer the via connects to, from the layer stack (Tools → Signal integrity → Via stub report). Back-drilled vias count their remaining stub.",fields:[L("max","Max stub length",.25)]},
    dfaSpacing:{poured:false,reads:["*"],category:"Placement",title:"DFA Spacing",altium:"DFASpacing",help:"Design for assembly: the gap between two components by package type pair (0402–0402, BGA–any …), body to body or courtyard to courtyard. Parts on opposite sides are not checked unless one is through-hole or Sides is Both. Edit the matrix in Design → Constraint manager → DFA.",
      fields:[{key:"matrix",label:"Package spacing matrix",kind:"dfaMatrix",types:["0201","0402","0603","0805","1206","melf","sod","sot","soic","qfp","qfn","bga","tht","connector","other"],def:[{a:"0201",b:"0201",gap:.15},{a:"0402",b:"0402",gap:.2},{a:"0603",b:"0603",gap:.25},{a:"0805",b:"0805",gap:.3},{a:"0402",b:"0603",gap:.25},{a:"soic",b:"any",gap:.4},{a:"qfp",b:"any",gap:.5},{a:"qfn",b:"any",gap:.5},{a:"bga",b:"any",gap:1},{a:"tht",b:"any",gap:.8},{a:"connector",b:"any",gap:1}]},L("defaultGap","Default gap",.25),C("measure","Measure",[["body","Body to body"],["courtyard","Courtyard to courtyard"]],"body"),C("sides","Sides",[["same","Same side (through-hole: both)"],["both","Both sides"]],"same")]},
    // Component clearance (collision-3d.js): 3D bodies and STEP meshes, flat and in the rigid-flex fold, including enclosure checks.
    componentClearance:{poured:false,reads:["*"],category:"Placement",title:"Component Clearance",altium:"ComponentClearance",two:true,help:"Gap between component 3D bodies: STEP models by their shape, others by the body or courtyard outline at the part height. Two bodies violate when they are closer than both the horizontal and the vertical clearance. On rigid-flex boards the check also runs fully folded, with the folded board. An MCAD enclosure is checked against every body with or without a rule; a rule can set its clearance, or exempt the components it names. The 3D view shows collisions (Collisions in the 3D view).",
      fields:[L("gap","Minimum horizontal clearance",.254),L("vertical","Vertical clearance",.254,{upper:MAX_ALTIUM_LENGTH}),C("mode","Check mode",[["bodies","3D bodies"],["boxes","Bounding boxes"],["authored","Own 3D bodies only"]],"bodies"),{...B("skipMissingBody","Exclude components without a 3D body",false),optional:true,omitNull:true,def:null},C("fold","Rigid-flex fold state",[["both","Flat and folded"],["flat","Flat"],["folded","Folded"]],"both"),B("board","Bodies against the folded board",true),{...B("enclosure","Check against enclosure",true),optional:true,omitNull:true,def:null},{...L("enclosureGap","Enclosure clearance",null,{optional:true,omitNull:true})}]},
    // Rigid-flex (rigid-flex.js). Checked only on boards with a flex stack, regions, substacks, bend lines or stiffeners.
    flexLayers:{poured:()=>"pours",reads:["*"],category:"Rigid-Flex",title:"Region Layer Availability",altium:"RegionLayers",help:"Copper, vias and pads on a copper layer that the board region's substack does not have: tracks, lines, arcs, fills, regions, text, pads and polygon pours.",fields:[]},
    flexVias:{poured:false,reads:["*"],category:"Rigid-Flex",title:"Flex Via Keepout",altium:"FlexViaKeepout",help:"Vias and plated holes inside flex regions, and closer than the keepout to a bend zone. Holes without plating are not checked: they have no barrel to crack. On a board without a rigid region only the bend keepout applies.",
      fields:[B("allowInFlex","Allow vias in flex regions",false),L("bendKeepout","Keepout from bend zones",1)]},
    bendKeepout:{poured:false,reads:["*"],category:"Rigid-Flex",title:"Bend Zone Components",altium:"BendZoneKeepout",help:"Pads and components inside a bend zone or within the keepout of it. Pads can have a keepout of their own.",fields:[L("keepout","Keepout",.5),L("padKeepout","Keepout for pads",null,{optional:true,omitNull:true})]},
    bendCrossing:{poured:false,reads:["*"],category:"Rigid-Flex",title:"Bend Line Crossing",altium:"BendLineCrossing",help:"Tracks, lines and arcs must run perpendicular to the bend line, within the tolerance, all through the bend zone. Corners at or above the corner angle in flex regions are reported as warnings: prefer curved routing.",
      fields:[I("tolerance","Perpendicular tolerance",10,0,89,"°"),{...I("cornerAngle","Warn on corners from",30,0,180,"°"),help:"0 turns the warning off."}]},
    bendRadius:{poured:false,reads:["*"],category:"Rigid-Flex",title:"Minimum Bend Radius",altium:"MinimumBendRadius",help:"IPC-2223 (Rev. C/D guideline table) bend ratio: inside bend radius at least N times the finished flex thickness, by copper layer count and static or dynamic flexing, in every flex region the bend zone reaches. Dynamic defaults 100x/150x/200x; dynamic multilayer flex is not recommended.",
      fields:[I("static1","Static, 1 layer",6,1,500,"×"),I("static2","Static, 2 layers",10,1,500,"×"),I("staticMulti","Static, 3+ layers",15,1,500,"×"),I("dynamic1","Dynamic, 1 layer",100,1,500,"×"),I("dynamic2","Dynamic, 2 layers",150,1,500,"×"),I("dynamicMulti","Dynamic, 3+ layers",200,1,500,"×")]},
    flexCopper:{poured:()=>"layers",reads:["*"],category:"Rigid-Flex",title:"Flex Copper Hatching",altium:"FlexCopperHatching",help:"Warns about solid polygon pours, copper regions and fills, and plane layers in flex regions. Use the Hatched pour style there.",fields:[B("requireHatch","Require hatched copper in flex",true)]},
    stiffener:{poured:false,reads:["*"],category:"Rigid-Flex",title:"Stiffener Placement",altium:"StiffenerPlacement",help:"Surface-mount components and pads need the stiffener behind them, on the other side of the board. Through-hole components need it under them, on the component side, so that the solder side stays free. Also components straddling a stiffener edge, and connectors and larger parts in flex without a stiffener.",
      fields:[B("requireBacking","Require a stiffener behind connectors",true),I("minPads","…and parts with at least this many pads",6,1,10000),L("padMargin","Stiffener edge beyond pads",null,{optional:true,omitNull:true})]},
    // Flex routing and construction (flex-drc.js).
    flexRouting:{poured:false,reads:["*"],category:"Rigid-Flex",title:"Flex Routing",altium:"FlexRouting",help:"Teardrops where tracks meet pads and vias in flex regions; tracks on different flex copper layers staggered rather than stacked (I-beam), adding up stacked stretches that follow one another; no track ends or width changes inside bend zones.",
      fields:[B("requireTeardrops","Require teardrops in flex",true),B("staggerLayers","Warn on stacked traces (I-beam)",true),L("minStackRun","Stacked length allowed",.5),B("bendTermination","Warn on track ends in bend zones",true)]},
    flexBuild:{poured:false,reads:["*"],category:"Rigid-Flex",title:"Flex Construction",altium:"FlexConstruction",help:"Bend zones keep the transition distance from rigid regions and the gap from stiffeners, do not overlap, and run across the flex to an edge, a slot or a cutout; coverlay webs between openings are at least the minimum web. Pad openings grow by the coverlay expansion, here and in the fabrication files. Shapes on the solder mask layer of a footprint add custom openings; shapes drawn on the board's solder mask layer do so only where no region has a solder mask on that side. A rigid region without a coverlay counts as having one. A region left with less than a quarter of its coverlay is reported.",
      fields:[L("transition","Bend zone to rigid region",1.5),L("stiffenerGap","Bend zone to stiffener",1),L("coverlayExpansion","Coverlay opening expansion",.1),L("minWeb","Minimum coverlay web",.25)]}
  };
  const RIGID_FLEX=new Set(["flexLayers","flexVias","bendKeepout","bendCrossing","bendRadius","flexCopper","stiffener","flexRouting","flexBuild"]);
  const ORDER=Object.freeze(Object.keys(TYPES));
  // Rule types the design rule check enforces. The others are stored for routing, fanout and fabrication tools.
  const CHECKED=new Set(ORDER.filter(t=>!["routingTopology","routingPriority","routingCorners","fanoutControl","solderMask","pasteMask","supplyNets"].includes(t)));
  // Net-wide checks stay in batch DRC; unrouted connections show as ratsnest, not markers.
  const NET_SCOPED_TYPES=Object.freeze(["unrouted","length","matchedLengths","delay","matchedDelays","relativeDelay","viaCount","smtToPlane","fabricationTestpointUsage","assemblyTestpointUsage"]);
  const NET_SCOPED_SET=new Set(NET_SCOPED_TYPES);
  const NET_WIDE=new Set(["unrouted","modifiedPolygon","length","matchedLengths","delay","matchedDelays","relativeDelay","componentClearance","viaCount","smtToPlane","fabricationTestpointUsage","assemblyTestpointUsage"]);
  // Checks that measure from every piece of copper on the board.
  const COPPER_GAPS=["clearance","sameNetClearance","zClearance","creepage","boardOutlineClearance"];
  // Checks that only run in batch DRC (not online while editing).
  const BATCH_ONLY=new Set([...[...NET_WIDE].filter(t=>t!=="componentClearance"),"routingTopology","roomDefinition","componentArea"]);
  // Built-in board checks governed by doc.ruleCheckSelection alongside authored rule types.
  const BUILTIN_CHECKS=Object.freeze([
    {type:"netAntennae",title:"Net Antennae",category:"Built-in Checks",help:"Track ends that connect to nothing of their net (stubs)."},
    {type:"courtyard",title:"Missing Courtyard",category:"Built-in Checks",help:"Placed footprints without a courtyard outline."},
    {type:"roomDefinition",title:"Room Definition",category:"Built-in Checks",help:"Components assigned to a room must lie inside it."},
    {type:"componentArea",title:"Component Keep-outs",category:"Built-in Checks",help:"Component bodies must stay out of the component keep-outs of a mechanical exchange and inside its keep-ins."}
  ]);
  const isCheckableType=t=>CHECKED.has(t)||t==="routingTopology";
  const CHECKABLE_TYPES=Object.freeze(ORDER.filter(isCheckableType));
  // Does a check that runs the types `wants` names (all of them for a full check) ask for flex rules? Then its report
  // also tells what they could not evaluate.
  const flexAsked=wants=>CHECKABLE_TYPES.some(t=>TYPES[t].category==="Rigid-Flex"&&wants(t));
  const ALL_CHECK_TYPES=Object.freeze([...CHECKABLE_TYPES,...BUILTIN_CHECKS.map(c=>c.type)]);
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
    if(f.signed?Math.abs(v)>100:(v<0||v>upper))fail([where+" must be between ",A.units.length(f.signed?-100:0,4,"#")," and ",f.signed?100:upper,"."]);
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
        if(typeof g!=="number"||!Number.isFinite(g)||g<0||g>MAX_LENGTH)fail([where+" · "+k+" must be between 0 and ",MAX_LENGTH,"."]);
      }
      return;
    }
    if(f.kind==="dfaMatrix"){if(!Array.isArray(v)||v.length>400||v.some(e=>!plain(e)||Object.keys(e).some(k=>!["a","b","gap"].includes(k))||![e.a,e.b].every(t=>t==="any"||f.types.includes(t))||typeof e.gap!=="number"||!(e.gap>=0)||e.gap>100))fail([where+" must list package type pairs with a gap from ",0," to ",100,"."]);return;}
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
    const error=Object.assign(Error(diagnostic?.message||"This filter expression could not be translated into a native rule scope."),{quiet:true});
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
  // A rule file someone picked, its layers read by any name they go by.
  const fromFile=data=>WaffleLayers.readRules({rules:migrate(data)}).rules;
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
  // The rules imported from Altium (their ids, each with its origin). The gaps of its pair rules guide routing: as in Altium Designer the check
  // does not use them as a minimum where a Clearance rule holds the space between the two nets (pairClearance).
  function altiumRules(board,project){const P=globalThis.WaffleProjectRules,p=project??globalThis.WaffleSignals?.projectOf?.(board);
    return new Map(P&&p?P.book(p).list.filter(r=>r.origin?.kind==="import"&&r.origin.tool==="Altium").map(r=>[r.id,r.origin]):[]);}
  // What a Width rule holds, as text. An import keeps that of a source rule in origin.limits, so that a later change shows.
  function widthLimits(r){
    const mm=v=>v==null?null:Math.round(v*1e6)/1e6,limits=(...values)=>values.map(mm);
    return JSON.stringify([r.enabled!==false,r.scope?.source,...limits(r.min,r.preferred,r.max),r.impedanceProfile||null,
      ...Object.keys(r.layers||{}).sort().map(l=>{const v=r.layers[l];return [l,...limits(v.widthMin,v.widthPreferred,v.widthMax)];})]);
  }
  // The same of a Clearance rule below source rules that were not converted: they lower it only as the import made it.
  function clearanceLimits(r){
    const mm=v=>Math.round(v*1e6)/1e6;
    return JSON.stringify([r.enabled!==false,r.scope?.source,r.scope2?.source,mm(r.gap),r.ignoreFootprintPadPairs===true,...[...CLEAR_PAIR_SET].filter(k=>own(r.objects||{},k)).map(k=>[k,mm(r.objects[k])])]);
  }
  function store(board,project,set,extras,options){const P=globalThis.WaffleProjectRules,p=project??globalThis.WaffleSignals?.projectOf?.(board);
    if(!P||!p)throw Error("Open the design in a project to change its rules.");
    // normalize() drops empty class maps; a set that emptied them (the last class removed) still says so.
    const next=validate(normalize(migrate(set)));for(const k of P.CLASS_KEYS)if(set[k]!==undefined)next[k]=set[k];P.store(p,board||null,next,extras,options);}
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
    const i=WaffleLayers.index(name);return i<0?null:i;
  };
  const layerLabel=l=>WaffleLayers.name(l);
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
        diagnostics:result?.diagnostics?.length ? result.diagnostics : [{...(unavailable&&{code:"unavailable"}),message:"The rule scope could not be compiled.", span:[0,(scope.source || "").length]}]};
      plans.set(key, entry);
      return entry;
    };
  }
  const PART_RELATIONS = new Set(["relation:componentclass","relation:xsignal","relation:xsignalclass","relation:signal","relation:tag"]);
  // Scope relations and fields by what they read (compile().members). A member relation tests a named
  // set of nets or components; an own relation or field reads the object alone; a variant field can
  // differ between the rule subjects of one object (a via on one layer, a pad's hole).
  const fieldOf = k => k.startsWith("field:") ? k.slice(6).toLowerCase() : null;
  const MEMBER_RELATIONS = new Set(["netclass","diffpair","diffpairclass","signal","tag","xsignal","xsignalclass","componentclass"]);
  const OWN_RELATIONS = new Set(["net","layer","component","pad","polygon","sheet"]);
  const SIGNAL_FIELDS = new Set(["signal","signal.name","polarity","paired"]);
  const LAYER_FIELDS = new Set(["layer","layer.name","multilayer","signallayer","innerlayer","outerlayer"]);
  const VARIANT_FIELDS = new Set([...LAYER_FIELDS,"side"]);
  const NET_NAME_FIELDS = new Set(["net","net.name","hasnet"]), DESIGNATOR_FIELDS = new Set(["component","component.designator","designator","ref"]);
  const OWN_FIELDS = new Set(["kind","layer","layer.name","net","net.name","component","component.designator","designator","ref","side","pin","pin.number",
    "hole","holesize","holediameter","drill","throughhole","smd","hasnet","inpolygon","teardrop","locked","fitted","dnp","diameter","width","height","length","room",
    "sheet","sheet.name"]);
  const needsMeasurement = plan => plan?.dependencies?.some(k=>k.startsWith("geometry:")||k.startsWith("rule:")||k==="field:length");
  // What a scope reads of its subject, by its plan's dependencies. netRead: the net alone (its name,
  // class, pair, signal or tag; a bound name, reference:, reads nothing of the subject). keyRead: what
  // a rule subject's key holds (compile() subjectKey): also its kind, layer, designator, pad number and
  // component class, and the signal fields of its net. Every other dependency (a geometry, a measurement, a rule
  // value, an xSignal, a room, a pad, a polygon, a sheet, any other field, a part type) reads more.
  const NET_READS = new Set(["field:net.name","field:net","relation:net","relation:netclass","relation:diffpair","relation:diffpairclass","relation:signal","relation:tag","kind:object"]);
  const KEY_RELATIONS = new Set(["relation:layer","relation:component","relation:componentclass"]);
  const KEY_FIELDS = new Set(["hasnet",...SIGNAL_FIELDS,...LAYER_FIELDS,"kind","component","component.designator","designator","ref","pin","pin.number"]);
  const PART_TYPE_KINDS = new Set(["kind:resistor","kind:capacitor","kind:inductor","kind:led"]);
  const netRead = k => k.startsWith("reference:") || NET_READS.has(k);
  // What it reads of an object that states its net as a name and no pair (extract's features): the net alone, with its signal.
  const namedNetRead = k => netRead(k) || k === "derived:signals" || SIGNAL_FIELDS.has(fieldOf(k)) || fieldOf(k) === "hasnet";
  const keyRead = k => netRead(k) || k === "derived:signals" || KEY_RELATIONS.has(k) || KEY_FIELDS.has(fieldOf(k)) || k.startsWith("kind:") && !PART_TYPE_KINDS.has(k);
  const isLayerDep = k => k === "relation:layer" || VARIANT_FIELDS.has(fieldOf(k));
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
  // What the checks hold a length to. An Altium file rounds the lengths of its rules and of its copper differently (5.905
  // and 5.9055 mil for one width), so on a board from one a length may miss its limit by up to ALTIUM_SLACK, whoever wrote
  // the rule. Every check asks here, and only what is a finding changes: the limit it states, the pours, the routers and
  // the tools keep to the rule. least(v), most(v): the limit v, moved so that a check that allows eps besides allows the
  // slack in all. A distance of 0 never keeps a gap.
  const ALTIUM_SLACK=5e-5,ROUND=1e-9,asWritten=v=>v;
  const EXACT={least:asWritten,most:asWritten};
  const TOLERANT={least:(v,eps=EPS)=>v>eps?Math.max(v-(ALTIUM_SLACK-eps)-ROUND,Math.min(v,2*eps)):v,
    most:(v,eps=EPS)=>v==null?v:v+(ALTIUM_SLACK-eps)+ROUND};
  // What tells such a board: the stamps that only the Altium importer writes (pcb-import.js), saved with the board. The name
  // of the file is in the import's record, and rules from Altium do not tell: a .RUL file can be opened on any board.
  const ALTIUM_STAMPS=["sourceArcVersion","sourceDetailVersion","sourceFlexVersion","sourceLayerVersion","sourceLockVersion","sourceMeanderVersion","sourceRecordVersion","sourceUnionVersion"];
  const judgement=doc=>ALTIUM_STAMPS.some(k=>doc?.[k]>0)?TOLERANT:EXACT;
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
    const waiting=new Set();   // the types with a rule whose scope compiler is not loaded
    for (const type of ORDER) byType[type] = [];
    let lengths;
    let queryContext;
    const plans = scopePlans(Q => queryContext = Q.context(project, cx?.doc, {domain:"pcb", defs:cx?.defs,...(cx?.store&&{store:cx.store}),allowUnknown:true,
      // The public board-only rule API already has its document and library.
      // A project context supplies its own authority-partitioned geometry.
      geometry:!project && cx?.doc ? globalThis.WaffleDesignQueryGeometry?.create({doc:cx.doc,defs:cx.defs,journal:cx?.store||globalThis.WaffleJournal}) : undefined,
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
    // What a scope says of an object, asked once for each net where it reads no more of the object than that (what it
    // compares a net with was read when this was compiled, as for the keys below).
    const netTests=new Map();
    function askOf(plan){
      if(!plan.dependencies.length||!plan.dependencies.every(namedNetRead))return plan.matches;
      let test=netTests.get(plan);
      if(!test){
        const known=new Map();
        netTests.set(plan,test=o=>{
          if(typeof o.net!=="string"||o.pair!=null||o.kind==="net")return plan.matches(o);
          let v=known.get(o.net);if(v===undefined)known.set(o.net,v=plan.matches(o));
          return v;
        });
        test.byNet=true;
      }
      return test;
    }
    const never = () => false, matcher = s => {const {plan}=plans(s);return plan?askOf(plan):never;};
    const measurementIssues=new Map();
    function missing(rule,side,plan,o){
      const d=plan.requiredMissing?.(o);
      if(!d)return;
      const key=JSON.stringify([rule.id,side,d.code,d.span]);
      if(!measurementIssues.has(key))measurementIssues.set(key,{...scopeDiagnostic(rule,side,d),objectId:o.id});
    }
    function single(rule,side,p){
      if(!needsMeasurement(p))return askOf(p);
      return o=>{const v=scopeTest(p,o);if(v===null)missing(rule,side,p,o);return v===true;};
    }
    const off=disabledRuleSets(set);
    for (const r of set.list) if (ruleActive(set,r,off)) {
      const a = plans(r.scope), b = r.scope2 && plans(r.scope2);
      if (a.unavailable || b?.unavailable) waiting.add(r.type);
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
    // replaces: a Clearance rule above one with a larger gap was put there to go below it, and so also goes below the least
    // clearance of a pour (a KiCad zone's; polygon-pour.js). A rule between net classes that is only below the board's own
    // rule says a class's clearance, and that never does.
    let most=0,scoped=0;
    for(const r of [...byType.clearance].reverse()){
      const classes=[r.scopePlan,r.scope2Plan].every(p=>p?.dependencies.includes("relation:netclass")&&p.dependencies.every(k=>k==="relation:netclass"||k==="kind:object"));
      if(r.gap<(classes?scoped:most)-1e-9)r.replaces=true;
      most=Math.max(most,r.gap);if(!allScope(r.scope)||!allScope(r.scope2))scoped=Math.max(scoped,r.gap);
    }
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
    // The pad number is in the keys once a keyed scope reads one: the pads of a net share a key otherwise.
    const answers=new Map();
    const F_NET=1,F_LAYER=2,F_COMP=4,F_PIN=8,F_PKG=16;
    function keyedGroup(type){
      let m=answers.get(type);
      // (Scopes that read nothing, All, answer at once: a key would cost more than it saves.)
      if(m===undefined){
        const plans=byType[type].flatMap(r=>[r.scopePlan,r.scope2Plan]).filter(Boolean);
        let fields=type==="fanoutControl"?F_PKG:0;
        const ok=plans.some(p=>p.dependencies.length)&&plans.every(p=>p.dependencies.every(keyRead));
        if(ok)for(const p of plans)for(const k of p.dependencies){
          const f=fieldOf(k);
          if((NET_READS.has(k)&&k!=="kind:object")||k==="derived:signals"||SIGNAL_FIELDS.has(f)||f==="hasnet")fields|=F_NET;
          else if(k==="relation:layer"||LAYER_FIELDS.has(f))fields|=F_LAYER;
          else if(k==="relation:component"||k==="relation:componentclass"||DESIGNATOR_FIELDS.has(f))fields|=F_COMP;
          else if(f==="pin"||f==="pin.number")fields|=F_PIN;
        }
        answers.set(type,m=ok?{first:new Map(),either:new Map(),pair:new Map(),subj:new Map(),fields}:null);
      }
      return m;
    }
    // Whether every scope of a type reads only what a subject key holds: none reads an outline, a place or a measurement.
    const byKey=type=>byType[type].every(r=>[r.scopePlan,r.scope2Plan].every(p=>!p||p.dependencies.every(keyRead)));
    // Whether any active scope of `type` can depend on layer or span (including uncompiled, non-keyed, or Altium-above rules).
    const readsLayer=type=>{
      if(waiting.has(type))return true;
      const rows=byType[type];
      if(!rows?.length)return false;
      if(!byKey(type)||type==="clearance"&&above().size>0)return true;
      return rows.some(r=>{
        const dual=Object.hasOwn(r,"scope2");
        if(allScope(r.scope)&&(!dual||allScope(r.scope2)))return false;
        const plans=dual?[r.scopePlan,r.scope2Plan]:[r.scopePlan];
        return plans.some(p=>!p||p.dependencies.some(isLayerDep));
      });
    };
    // The key holds only the fields a rule type's keyed scopes actually read, as their readers read them:
    // subjects with one key are one subject to every scope of that type.
    const named=(v,field)=>v&&typeof v==="object"?[v[field]]:v;
    const badKeyStr=s=>typeof s!=="string"||s.indexOf("\u0001")>=0||s.indexOf("\u0002")>=0;
    function fallbackKey(o,k0,fields){
      const item=o.item||o,span=o.span,k=o.kind||item.kind;
      const isNet=k0==="net"||k0==="netlabel"||k==="net"||k==="netlabel";
      return "\u0004"+JSON.stringify([
        k0,k,
        fields&F_NET&&isNet?o.name:null,fields&F_NET&&isNet?item.name:null,fields&F_NET&&isNet?item.text:null,
        fields&F_NET?named(o.net,"name"):null,fields&F_NET?item.net:null,fields&F_NET?o.pair:null,
        fields&F_LAYER?o.layer:null,fields&F_LAYER?item.layer:null,fields&F_LAYER?span?.[0]:null,fields&F_LAYER?span?.[1]:null,
        fields&F_COMP?named(o.component,"ref"):null,fields&F_COMP?(o.part||item).ref:null,fields&F_COMP?o.designator:null,fields&F_COMP?item.designator:null,
        fields&F_PKG?o.package:null,fields&F_PIN?o.pin??o.number??item.number:null
      ]);
    }
    function subjectKey(o,fields){
      const item=o.item||o,k=o.kind||item.kind,k0=queryContext?queryContext.kindOf(o):k;
      let span=null;
      if(fields&F_LAYER){
        if(o.span!=null){
          if(!Array.isArray(o.span)||o.span.length<2||typeof o.span[0]!=="number"||typeof o.span[1]!=="number")return null;
          span=o.span;
        }else{
          const kl=typeof k==="string"?k.toLowerCase():k;
          if(k0==="pad"||k0==="via"||kl==="pad"||kl==="via")return null;
        }
      }
      let mask=0,s="";
      if(k0!=null){if(badKeyStr(k0))return fallbackKey(o,k0,fields);mask|=1;s+="\u0001"+k0;}
      if(k!=null){if(badKeyStr(k))return fallbackKey(o,k0,fields);mask|=2;s+="\u0001"+k;}
      if(fields&F_NET){
        if(k0==="net"||k0==="netlabel"||k==="net"||k==="netlabel"){
          const n2=o.name,n3=item.name,n4=item.text;
          if(n2!=null){if(badKeyStr(n2))return fallbackKey(o,k0,fields);mask|=4;s+="\u0001"+n2;}
          if(n3!=null){if(badKeyStr(n3))return fallbackKey(o,k0,fields);mask|=8;s+="\u0001"+n3;}
          if(n4!=null){if(badKeyStr(n4))return fallbackKey(o,k0,fields);mask|=16;s+="\u0001"+n4;}
        }
        const onet=o.net,objNet=!!(onet&&typeof onet==="object"),n5=objNet?onet.name:onet,n6=item.net,n7=o.pair;
        if(objNet)mask|=262144;
        if(n5!=null){if(badKeyStr(n5))return fallbackKey(o,k0,fields);mask|=32;s+="\u0001"+n5;}
        if(n6!=null){if(badKeyStr(n6))return fallbackKey(o,k0,fields);mask|=64;s+="\u0001"+n6;}
        if(n7!=null){if(badKeyStr(n7))return fallbackKey(o,k0,fields);mask|=128;s+="\u0001"+n7;}
      }
      if(fields&F_LAYER){
        const n8=o.layer,n9=item.layer;
        if(n8!=null){if(badKeyStr(n8))return fallbackKey(o,k0,fields);mask|=256;s+="\u0001"+n8;}
        if(n9!=null){if(badKeyStr(n9))return fallbackKey(o,k0,fields);mask|=512;s+="\u0001"+n9;}
        if(span){mask|=3072;s+="\u0001"+span[0]+"\u0001"+span[1];}
      }
      if(fields&F_COMP){
        const oc=o.component,objComp=!!(oc&&typeof oc==="object"),n12=objComp?oc.ref:oc,n13=(o.part||item).ref,n14=o.designator,n15=item.designator;
        if(objComp)mask|=524288;
        if(n12!=null){if(badKeyStr(n12))return fallbackKey(o,k0,fields);mask|=4096;s+="\u0001"+n12;}
        if(n13!=null){if(badKeyStr(n13))return fallbackKey(o,k0,fields);mask|=8192;s+="\u0001"+n13;}
        if(n14!=null){if(badKeyStr(n14))return fallbackKey(o,k0,fields);mask|=16384;s+="\u0001"+n14;}
        if(n15!=null){if(badKeyStr(n15))return fallbackKey(o,k0,fields);mask|=32768;s+="\u0001"+n15;}
      }
      if(fields&F_PKG){
        const n17=o.package;
        if(n17!=null){if(badKeyStr(n17))return fallbackKey(o,k0,fields);mask|=65536;s+="\u0001"+n17;}
      }
      if(fields&F_PIN){
        const n18=o.pin??o.number??item.number;
        if(n18!=null){
          if(typeof n18==="number"){mask|=1179648;s+="\u0001"+n18;}
          else{if(badKeyStr(n18))return fallbackKey(o,k0,fields);mask|=131072;s+="\u0001"+n18;}
        }
      }
      return mask+s;
    }
    const pairKey=(a,b,fields)=>{const x=subjectKey(a,fields),y=x==null?null:subjectKey(b,fields);return y==null?null:x<y?x+"\u0002"+y:y+"\u0002"+x;};
    function rememberMap(m,key,ask){
      if(!m||key==null)return ask();
      let r=m.get(key);
      if(r===undefined){if(m.size>=65536)m.clear();m.set(key,r=ask());}
      return r;
    }
    function matchCachedPair(type,a,b,group){
      const {pair:pairMap,subj,fields}=group;
      const xa=subjectKey(a,fields),xb=xa==null?null:subjectKey(b,fields);
      if(xb==null)return byType[type].find(r=>pairMatches(r,a,b))??null;
      const list=byType[type],n=list.length;
      if(subj.size>=65536){subj.clear();pairMap.clear();}
      let ea=subj.get(xa);if(!ea)subj.set(xa,ea={id:subj.size,c:new Uint8Array(n<<1)});
      let eb=subj.get(xb);if(!eb)subj.set(xb,eb={id:subj.size,c:new Uint8Array(n<<1)});
      const lo=ea.id<eb.id?ea.id:eb.id,hi=ea.id<eb.id?eb.id:ea.id;
      const pk=hi<67108864?lo*67108864+hi:lo+":"+hi;
      const hit=pairMap.get(pk);
      if(hit!==undefined)return hit;
      const ca=ea.c,cb=eb.c;
      let found=null;
      for(let i=0;i<n;i++){
        const r=list[i],i1=i<<1,i2=i1+1;
        if(r.m2.byNet){
          let v=cb[i2];if(!v)cb[i2]=v=r.m2(b)?2:1;
          if(v===2){let u=ca[i1];if(!u)ca[i1]=u=r.m1(a)?2:1;if(u===2){found=r;break;}}
          v=ca[i2];if(!v)ca[i2]=v=r.m2(a)?2:1;
          if(v===2){let u=cb[i1];if(!u)cb[i1]=u=r.m1(b)?2:1;if(u===2){found=r;break;}}
        }else{
          let u=ca[i1];if(!u)ca[i1]=u=r.m1(a)?2:1;
          if(u===2){let v=cb[i2];if(!v)cb[i2]=v=r.m2(b)?2:1;if(v===2){found=r;break;}}
          u=cb[i1];if(!u)cb[i1]=u=r.m1(b)?2:1;
          if(u===2){let v=ca[i2];if(!v)ca[i2]=v=r.m2(a)?2:1;if(v===2){found=r;break;}}
        }
      }
      if(pairMap.size>=65536)pairMap.clear();
      pairMap.set(pk,found);
      return found;
    }
    function first(type,o){const g=keyedGroup(type);return rememberMap(g?.first,g&&subjectKey(o,g.fields),()=>{for(const r of byType[type])if(extra(r,o)&&r.m1(o))return r;return null;});}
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
    function either(type,a,b){const g=keyedGroup(type);return rememberMap(g?.either,g&&pairKey(a,b,g.fields),()=>eitherRule(type,a,b));}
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
      if(!r.measured)return r.m2.byNet?r.m2(b)&&r.m1(a)||r.m2(a)&&r.m1(b):r.m1(a)&&r.m2(b)||r.m1(b)&&r.m2(a);
      const p=r.scopePlan,q=r.scope2Plan, x=scopeTest(p,a), y=scopeTest(q,b);
      if(x===true&&y===true)return true;
      const u=scopeTest(p,b),v=scopeTest(q,a);
      if(u===true&&v===true)return true;
      if(x!==false&&y!==false){if(x===null)missing(r,"scope",p,a);if(y===null)missing(r,"scope2",q,b);}
      if(u!==false&&v!==false){if(u===null)missing(r,"scope",p,b);if(v===null)missing(r,"scope2",q,a);}
      return false;
    }
    // Where every scope of a type is for all objects or names pads or vias (kinds), a pair of other objects has the
    // first rule for all objects (rule), whatever else the two are: most pairs of a board, asked without a key.
    const byKind=new Map();
    function kindsRead(type){
      let m=byKind.get(type);
      if(m===undefined){
        const all=r=>allScope(r.scope)&&allScope(r.scope2),named=byType[type].flatMap(r=>[[r.scope,r.scopePlan],[r.scope2,r.scope2Plan]]).filter(([s])=>!allScope(s)).map(([,plan])=>plan.kind);
        byKind.set(type,m=named.length&&named.every(k=>k==="pad"||k==="via")&&!byType[type].some(r=>r.measured)?{kinds:new Set(named),rule:byType[type].find(all)??null}:null);
      }
      return m;
    }
    function pair(type,a,b){
      const k=kindsRead(type),one=a,two=b;
      if(type==="clearance"){a=clearanceSubject(a);b=clearanceSubject(b);}
      let r;
      if(k&&!k.kinds.has(queryContext.kindOf(a))&&!k.kinds.has(queryContext.kindOf(b)))r=k.rule;
      else{
        const all=keyedGroup(type);
        r=all?matchCachedPair(type,a,b,all):byType[type].find(r=>pairMatches(r,a,b))??null;
      }
      if(type==="clearance"&&r&&above().size)r=leastAbove(r,a,b);
      return r&&footprintPads(r,one,two)?null:r;
    }
    const footprintPads=(r,a,b)=>r.ignoreFootprintPadPairs&&a.kind==="pad"&&b.kind==="pad"&&a.ck!=="hole"&&b.ck!=="hole"&&a.id!=null&&a.id===b.id&&a.component&&a.component===b.component;
    const clearanceRule=(a,b)=>pair("clearance",a,b);
    // Whether a Clearance rule holds a pair, asked for no check of it: a rule preview counts what clearanceRule is asked.
    const heldApart=(a,b)=>!!pair("clearance",a,b);
    // What rules of an Altium source that were not converted can hold of the objects of a Clearance rule below them
    // (origin.above of that rule, altium-rule-conversion.js): rule id -> [{gap, objects, scopes, pairs}]. Waffle cannot tell
    // whether they do, so the least gap holds there, as a copy of the rule (its base). A rule changed since the import holds
    // in full (origin.limits). pairs: only the two nets of one pair ("same"), or of two pairs ("other").
    let aboves=null;
    const lesser=new Map(); // by rule
    function above(){
      if(aboves)return aboves;
      aboves=new Map();
      const length=v=>Number.isFinite(v)&&v>=0;
      for(const r of byType.clearance){
        const origin=altium().get(r.id),list=origin?.above;if(!Array.isArray(list)||origin.limits!==clearanceLimits(r))continue;
        const read=list.filter(x=>plain(x)&&plain(x.scope)&&plain(x.scope2)&&length(x.gap)&&(x.objects==null||plain(x.objects)&&Object.entries(x.objects).every(([k,v])=>CLEAR_PAIR_SET.has(k)&&length(v))))
          .map(x=>({...x,m1:matcher(x.scope),m2:matcher(x.scope2)}));
        if(read.length)aboves.set(r.id,read);
      }
      return aboves;
    }
    const leastAbove=(r,a,b)=>{const list=above().get(r.id);return list?lessOf(r,list,a,b,x=>x.m1(a)&&x.m2(b)||x.m1(b)&&x.m2(a)):r;};
    function lessOf(r,list,a,b,holds){
      let key="",p=null,q=null;
      for(let k=0;k<list.length;k++){
        const x=list[k];
        if(x.pairs){
          p??=pairOfNet.get(a.net)||false;q??=pairOfNet.get(b.net)||false;
          if(!p||!q||(x.pairs==="same"?p!==q||a.net===b.net:p===q))continue;
        }
        if(holds(x,a,b))key+=k+",";
      }
      if(!key)return r;
      let kept=lesser.get(r);if(!kept)lesser.set(r,kept=new Map());
      let less=kept.get(key);
      if(!less)kept.set(key,less={...r,...leastClearance([r,...key.slice(0,-1).split(",").map(k=>list[+k])]),base:r});
      return less;
    }
    // The Clearance rules of the objects of `list` (extract's features, which stand while it is used).
    //   least(first(i, j), i, j)  what clearanceRule gives for list[i] and list[j]. First is the rule that holds the two; what
    //                             the rules above it can hold (above) only lessens its gaps.
    //   reaches(limit)            how far each object is held from any other at most; limit(r, a, b) is what a rule asks of
    //                             two kinds.
    // A scope is asked once for each object, or once for each net where it reads no more than that. Where one must measure
    // there is no first, and clearanceRule tells.
    function clearanceTable(list){
      const measured=byType.clearance.some(r=>r.measured),always=()=>true;
      const asked=new Map();let ids=null,count=0;
      function netIds(){
        if(ids)return ids;
        const known=new Map();ids=new Int32Array(list.length);
        list.forEach((o,i)=>{const k=typeof o.net==="string"&&o.pair==null?o.net:o;let id=known.get(k);if(id===undefined)known.set(k,id=known.size);ids[i]=id;});
        count=known.size;return ids;
      }
      // Whether a scope holds object i; null for all objects.
      function side(scope){
        if(allScope(scope))return null;
        const plan=plans(scope).plan;if(!plan)return never;
        let test=asked.get(plan);
        if(!test){
          const at=plan.dependencies.every(namedNetRead)?netIds():null,known=new Uint8Array(at?count:list.length);
          asked.set(plan,test=i=>{const k=at?at[i]:i;return (known[k]||=plan.matches(clearanceSubject(list[i]))?2:1)===2;});
          test.byNet=!!at;
        }
        return test;
      }
      // (Either order of a rule's scopes is the same rule: a is the one that is asked for less.)
      const row=r=>{
        if(r.measured)return {r,a:always,b:always};
        const a=side(r.scope),b=side(r.scope2);
        return !a||b&&!a.byNet&&b.byNet?{r,a:b,b:a}:{r,a,b};
      };
      const holds=({a,b},i,j)=>!a||a(i)&&(!b||b(j))||a(j)&&(!b||b(i));
      const rows=byType.clearance.map(r=>({...row(r),above:above().get(r.id)?.map(rule=>({...rule,...row(rule)}))}));
      function first(i,j){for(const x of rows)if(holds(x,i,j))return x;return null;}
      function least({r,above},i,j){
        if(above)r=lessOf(r,above,list[i],list[j],y=>holds(y,i,j));
        return footprintPads(r,list[i],list[j])?null:r;
      }
      function reaches(limit){
        const kinds=[...new Set(list.map(o=>o.ck))],most=r=>new Map(kinds.map(a=>[a,Math.max(0,...kinds.map(b=>limit(r,a,b)))]));
        // (One of a rule's two sides reaches out to the other.)
        const out=new Float64Array(list.length),all=new Map(kinds.map(k=>[k,0])),some=[];
        for(const {r,a} of rows){
          const m=most(r);
          if(a)some.push([a,m]);else for(const [k,v] of m)if(v>all.get(k))all.set(k,v);
        }
        list.forEach((o,i)=>{let v=all.get(o.ck);for(const [by,m] of some){const w=m.get(o.ck);if(w>v&&by(i))v=w;}out[i]=v;});
        return out;
      }
      return {first:measured?null:first,least,reaches};
    }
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
        rules.push({id:r.id,type:r.type,sides,json:JSON.stringify(r,(k,v)=>k==="m1"||k==="m2"||k==="scopePlan"||k==="scope2Plan"||k==="replaces"?undefined:v),replaces:!!r.replaces});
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

    let stockIds=null;
    const isStock=r=>(stockIds??=new Set(set.list.filter(stockRule).map(x=>x.id))).has(r.id);
    // The rules of this set that came from Altium: id -> origin.
    let altiumIds=null;
    const altium=()=>{if(!altiumIds){const ids=cx?.doc?altiumRules(cx.doc,project):new Map();altiumIds=new Map(set.list.filter(r=>ids.has(r.id)).map(r=>[r.id,ids.get(r.id)]));}return altiumIds;};
    // Whether a pair rule gives the width of its tracks on a layer: one from Altium does, another only by limits that are not
    // Waffle's defaults, which every pair rule has. An impedance profile must have values for the layer.
    function givesWidth(r,layer){
      if(r.impedanceProfile)return !!profileAt(r,layer,cx.doc,profiles);
      const {widthMin,widthMax}={...r,...(r.layers&&own(r.layers,layer)?r.layers[layer]:null)},stock=TYPES.diffPairsRouting.fields;
      return (widthMin>0||widthMax!=null)&&(altium().has(r.id)||stock.some(f=>f.key==="widthMin"&&f.def!==widthMin||f.key==="widthMax"&&f.def!==(widthMax??null)));
    }
    // The rules that hold the width of a track: {pair, width}, each null for none. On a board with rules from Altium a pair's
    // track follows the Differential Pairs Routing rule that gives its width (pair) in place of a Width rule that is as the
    // source has it, or Waffle's default. Any other Width rule holds it too: one made or changed in Waffle, a fabricator's
    // (also below the one that gives way), one of an import that did not keep the source's limits. Elsewhere Width holds it,
    // beside the pair check. Every check, the editors and the router ask here, whatever the check selection, so they agree.
    function trackWidth(t){
      const p=altium().size&&(t.width===undefined||t.width>0)&&!(t.points?.length<2)&&pairOfNet.get(t.net),layer=t.layer||"Top",r=p?pairRule({first},p,layer):null;
      const width=first("width",t);
      if(!r||!givesWidth(r,layer))return {pair:null,width};
      if(width&&!isStock(width)&&altium().get(width.id)?.limits!==widthLimits(width))return {pair:r,width};
      return {pair:r,width:byType.width.find(w=>/^(?:fab|fp)-/.test(presetRuleKey(w)??"")&&w.m1(t))??null};
    }

    return {set,...judgement(cx?.doc),byType,first,viaStyle,either,pair,directed,clearanceRule,clearanceTable,heldApart,isStock,altium,trackWidth,above,waiting,clearanceReady:!waiting.has("clearance"),classes,pairs,pairOfNet,pairClasses,matcher,profiles,signals:env,dependencies,diagnostics,measurementIssues,recheckBoardItems,recheckFor,members,byKey,readsLayer};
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
  // The Differential Pairs Routing rule a pair's tracks on a layer follow.
  const pairRule=(R,pair,layer)=>R.first("diffPairsRouting",{net:pair.positive,pair:pair.name,layer,span:sideSpan(layer)});
  // In Altium Designer the Clearance rule also holds the two tracks of a pair apart. Where no Clearance rule of an imported
  // board governs them, as the source rule was not converted, the gap its pair rule states does, else Waffle's default
  // clearance. -> null: Clearance rules hold every pair; else {limit(pair, layer) -> {gap, rule, judged}, free(a, b): whether
  // no Clearance rule governs these two tracks}.
  const PAIR_CLEARANCE="Pair clearance";
  function pairClearance(R,board){
    if(!R.pairs.size||R.byType.clearance.some(r=>allScope(r.scope)&&allScope(r.scope2))||!R.altium().size)return null;
    const limits=new Map();
    return {limit(p,layer){
      const key=p.name+"\u0001"+layer;let limit=limits.get(key);
      if(!limit){
        const r=pairRule(R,p,layer),rule=r&&!R.isStock(r)?r:null,gap=rule&&constraint(rule,layer,null,board,R.profiles).gapMin;
        // judged: the pair check itself holds the tracks to this rule's gap (diffPairCheck).
        limits.set(key,limit={gap:gap>0?gap:defaults().defaults.clearance,rule,judged:!!rule&&(!R.altium().has(rule.id)||!!profileAt(rule,layer,board,R.profiles))});
      }
      return limit;
    },free:(a,b)=>!R.clearanceRule(a,b)};
  }
  // The objects of different nets on a layer that no Clearance rule holds apart: {kinds, example: [a, b]}, or null. Objects of
  // a kind that the rules' scopes treat alike are asked for once. kinds: those of which two are not held apart, else those of
  // which one is not held apart from another kind.
  const LOOSE_KINDS=[["tracks","track"],["arcs","arc"],["pads","smd","th"],["vias","via"],["fills","fill"],["regions","region"],["text","text"]];
  function looseObjects(R,objects){
    const CR=R.byType.clearance;
    if(CR.some(r=>allScope(r.scope)&&allScope(r.scope2)))return null;
    // (Without its id, so that the pads of one footprint stand for any two.)
    const free=(a,b)=>a!==b&&a.net!==b.net&&a.span[0]<=b.span[1]&&b.span[0]<=a.span[1]&&!R.heldApart({...a,id:undefined},{...b,id:undefined});
    const kinds=new Set(),issues=new Set(R.measurementIssues.keys()),of=LOOSE_KINDS.map(([kind,...cks])=>({kind,list:objects.filter(o=>cks.includes(o.ck)),some:[]}));
    let example=null;
    for(const k of of){
      const groups=new Map();
      for(const o of k.list){
        const s=clearanceSubject(o),key=[o.ck,...o.span,...CR.map(r=>(r.m1(s)?1:0)+(r.m2(s)?2:0))].join(),nets=groups.get(key);
        if(nets&&(nets.length>1||nets[0]===o.net))continue;
        if(nets)nets.push(o.net);else groups.set(key,[o.net]);
        const other=k.some.find(x=>free(x,o));k.some.push(o);
        if(other){kinds.add(k.kind);example??=[other,o];break;}
      }
    }
    if(!kinds.size)for(const [i,k] of of.entries())for(const l of of.slice(i+1))for(const a of k.some){
      const b=kinds.has(k.kind)&&kinds.has(l.kind)?null:l.some.find(x=>free(a,x));
      if(b){kinds.add(k.kind).add(l.kind);example??=[a,b];}
    }
    // What a scope must measure of these objects is no gap in the check: they are not near each other.
    for(const key of R.measurementIssues.keys())if(!issues.has(key))R.measurementIssues.delete(key);
    return kinds.size?{kinds:LOOSE_KINDS.map(([k])=>k).filter(k=>kinds.has(k)),example}:null;
  }
  const looseText=kinds=>kinds.length===LOOSE_KINDS.length?"objects":kinds.length>1?kinds.slice(0,-1).join(", ")+" and "+kinds.at(-1):kinds[0];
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
  const knownBy=i=>i?JSON.stringify([i.ref,i.name]):"";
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
    // A scope that could not be bound may bind now, when an object came, went or changed what it is known by, or,
    // where its anchor had no geometry, was edited at all.
    if(R.diagnostics.length)for(const x of S.objects.values())
      if(R.diagnostics.some(d=>d.code==="geometry")||knownBy(x.was?.item)!==knownBy(x.now?.item))return false;
    // A part that came, went, or changed its designator, definition or pins rebinds what names it
    // (component classes, signals, a designator two parts shared).
    let hasPart=false;
    for(const x of S.objects.values()){
      const was=x.was?.kind==="part"?x.was.item:null,now=x.now?.kind==="part"?x.now.item:null;
      if(!was&&!now)continue;
      hasPart=true;
      if(!was||!now||was.ref!==now.ref||was.def!==now.def||JSON.stringify(was.pinNets||null)!==JSON.stringify(now.pinNets||null))return false;
    }
    // A scope that reads geometry, another object or a measurement took them as they stood when compiled, or
    // when it was first asked: an edit and its undo leave no object changed, and may have stood in between.
    if(frozenChanged(R,S,hasPart))return false;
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
    const env={project:options.project,...storeEnv},storeKey=store||globalThis.WaffleJournal;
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
    delay:"WaffleTiming",matchedDelays:"WaffleTiming",relativeDelay:"WaffleTiming",componentClearance:"WaffleCollision3D",componentHeight:"WaffleSTEP",routingTopology:"WaffleTopology",
    parallelSegment:"WaffleParallelSegment",returnPath:"WaffleReturnPath",currentCapacity:"WaffleIPC2152",returnPathVia:"WaffleViaFence",
    zClearance:"WaffleZClearance",flexLayers:"WaffleFlexDRC",flexRouting:"WaffleFlexDRC",flexBuild:"WaffleFlexDRC",width:"WaffleImpedanceChecks",diffPairsRouting:"WaffleImpedanceChecks",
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
  // What each rule type reads of poured copper. pourCheck: the types drc-pours.js checks it for, against all other
  // copper and the board's edge (drc() leaves it to that check). poured(rule): whether a check here reads the board's
  // regions for the rule, or gives its findings a text or a place that depends on them, so that a refill runs it again:
  // "board" where it reads the board alone, "features" where it measures extracted features against them, "layers" where
  // it reads only which regions there are (layer, net, how filled) and not where their copper lies, "pours" where it
  // reads the copper of one pour at a time and nothing else with it, "nets" where it reads what the board's
  // connectivity joins through them; false where it reads none. A type that does not say counts as reading them
  // ("features", the most a check can read). rulesReadingPours(rules, types): the types that do, with that answer.
  // dragPours: the type reads only how much copper each layer has, so an object in the hand is checked with the copper
  // as it was before the drag, as for "layers" (drc-online.js previewTentative).
  const POUR_CHECKS=Object.freeze(ORDER.filter(t=>TYPES[t].pourCheck));
  const pourChecks=(doc,options)=>POUR_CHECKS.filter(t=>checkSelected(doc,t,options));
  function rulesReadingPours(list,types=null){
    const out=new Map();
    for(const r of list||[])if(r.enabled!==false&&(!types||types.includes(r.type))){const {poured=()=>"features"}=TYPES[r.type]||{},reads=poured&&poured(r);if(reads&&out.get(r.type)!=="features")out.set(r.type,reads);}
    return out;
  }
  const MORE_RULE_TYPES=ORDER.filter(t=>RULE_MODULES[t]==="WaffleMoreRules");
  // The features beyond copper these objects produce (the ones RULE_READS names), from one extraction of
  // them alone that builds no overlay: overlay ink, legend ink (a part's text and footprint, text, or an
  // object on an overlay layer) and pad mask openings. Any pad can have one, also a pad whose hole left it no copper,
  // which the extraction does not list. Vias give no opening: no check measures one.
  function featuresOf(doc,defs,items){
    const geo=extract(WaffleCopper.part(doc,items),defs,{silk:false}),out=new Set();
    if(geo.overlay)out.add("silk");
    if(items.some(i=>i.kind==="part"||i.kind==="label"||i.kind==="text"||SILK.has(i.layer)))out.add("legend");
    if(items.some(i=>i.kind==="part"||i.kind==="pad"))out.add("openings");
    return out;
  }
  // The types an edit can change: those reading one of its object kinds (any, with kinds null) or one of
  // the features its objects produce or produced (featuresOf; every feature, with features null).
  function rulesReadingKinds(ruleTypes,kinds,features=null){
    if(!kinds&&!features)return [...ruleTypes];
    const set=kinds&&(kinds instanceof Set?kinds:new Set(kinds));
    return [...ruleTypes].filter(t=>!own(RULE_READS,t)||RULE_READS[t].some(k=>READ_FEATURES.has(k)?!features||features.has(k):!set||k==="*"||set.has(k)));
  }
  // Whether the checks of a board measure the 3D bodies of its parts: an enclosure and the component areas of a mechanical
  // exchange bound them on every board, and these rules do.
  const hasComponentAreas=doc=>!!doc?.items?.some(i=>(i.mcadKind==="component"||i.mcadKind==="keepin")&&i.points?.length>=3&&WaffleLayers.isKeepout(i));
  const boundsBodies=doc=>!!(doc.mcad?.enclosure||globalThis.WaffleMCADStep?.current?.(doc)||doc.items?.some(i=>i.mcadKind==="component"||i.mcadKind==="keepin"));
  const measuresBodies=(rules,doc)=>boundsBodies(doc)||!!rules?.list?.some(r=>r.enabled!==false&&(r.type==="componentClearance"||r.type==="componentHeight"));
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
    if(doc&&boundsBodies(doc))add("WaffleCollision3D");
    return [...out];
  }
  // The whole check of a board: drc()'s, and that of poured copper (drc-pours.js), which drc() leaves out. For all who ask
  // what breaks a board's rules; it throws where that of poured copper is not loaded with what it needs. options as
  // drc()'s, and onPours(list): the findings of poured copper listed.
  const checkBoard = (doc, defs, rules, options) => drain(checkBoardSteps(doc, defs, rules, options));
  // The same in steps: an iterator that may be paused, or left for good, wherever it yields.
  function* checkBoardSteps(doc, defs, rules, options = {}) {
    // @ts-ignore CommonJS entry point. Browser and worker loaders declare the check. Before drc(), so that every run has the same modules.
    if (!globalThis.WaffleDRCPours && typeof module !== "undefined" && typeof require === "function") require("./drc-pours.js");
    const types = pourChecks(doc, options);
    // (options.tell hears of this check as the last step, after drc()'s rule types.)
    let steps = 0;
    const tell = options.tell && types.length ? step => { steps = step.total; options.tell({...step, total: steps + 1}); } : options.tell;
    const result = yield* drcSteps(doc, defs, rules, {...options, tell});
    if (!types.length) {
      options.onPours?.([]);
      return result;
    }
    if (!globalThis.WaffleDRCPours) throw Error("The check of poured copper is not loaded.");
    options.tell?.({index: steps, total: steps + 1, label: "Poured copper"});
    const netSet = result.checkedNets ? new Set(result.checkedNets) : null;
    const cap = options.limit ?? 2000, pours = options.onPours ? [] : null;
    let netIdx = options.netIndex ?? null, byId, count = 0;
    const checked = yield* globalThis.WaffleDRCPours.steps(doc, defs, rules, {...options, types, onViolation(v) {
      if (netSet && !violationNets(v, netIdx ??= itemNetIndex(doc)).some(n => netSet.has(n))) return;
      byId ??= new Map(result.rules.map(rule => [rule.id, rule]));
      const rule = byId.get(v.ruleId);
      if (!rule) return;
      count++;
      if (++rule.count > cap) return;
      if (rule.ruleSet) v.ruleSet = rule.ruleSet;
      result.violations.push(v);
      pours?.push(v);
    }});
    if (checked.pending) {
      result.complete = false;
      result.notes.push("Poured copper checks are waiting for the design rules.");
    }
    if (pours) options.onPours(pours);
    if (count) {
      result.total += count;
      result.notes.push("Poured copper checked against other copper, keep-outs and the board edge: " +
        count + " violation" + (count === 1 ? "" : "s") + ".");
    }
    return result;
  }
  // What can change a check without an edit: the day (=CurrentDate in board text) and the Single "\" negation preference,
  // which letter text, the language of its findings, imported copper becoming Waffle's own (polygon-pour.js adopt, in place),
  // the 3D models and the enclosure loaded for the board, the files of KiCad's 3D model folders, and which of the lazy modules below are loaded: those checkBoard() and
  // the modules it calls use when present.
  // tests/formats/release-one-check.cjs fails when their scripts name a module of lazy.js that is not listed; it does not
  // see a global that lazy.js does not register. stats.copperPending is the other one. release.js judges both.
  const READ_MODULES=Object.freeze([...new Set([...Object.values(RULE_MODULES),"WaffleXSignals","WaffleRooms","WaffleRigidFlex","WaffleImpedance","WaffleStackup","WaffleStackupMaterials",
    "WaffleViaStack","WaffleConnectivity","WafflePolygonOverlay","WafflePolygonPour","WafflePCBPours","WafflePCBDraw","WafflePCBText","WafflePCBTextRich","WaffleStrokeFont","WaffleVectorize","WaffleNoteFields",
    "WaffleMaskOpenings","WaffleLandContours","WaffleGeometryCurves","WaffleGeometryMaterial","WaffleResolvedGeometry","WaffleComponentClasses","WaffleSignals","WaffleNetIntent",
    "WaffleMultichannel","WaffleVariants","WaffleAltiumRules","WaffleAltiumRecords","WaffleFabPresets","WaffleFabPresetsJLCPCB","WaffleFabProfiles","WaffleDesignQuery","WaffleDesignQueryRecord","WaffleDesignQueryParser","WaffleQueryExchange",
    "WaffleCalculationCore","WaffleCalculationIntent","WaffleCalculationHelpers","WafflePreferredValues","WaffleElectricalMaterial","WaffleRegionLimits","WaffleSI","WafflePDN","WaffleCopperSolver","WaffleRouter","WaffleMCAD","WaffleMCADStep","WaffleSTEP","WaffleSTEPImport","WaffleFlexFold",
    "WafflePartBody","WafflePartModels","WaffleEngine","WaffleEditSummary","WaffleJournal","WaffleDRC"])]);
  // unrecorded: all but the modules. A worker's copy of the design holds them as they were (release-session.js).
  const unrecorded=doc=>[new Date().toISOString().slice(0,10),globalThis.WaffleSchAppearance?.singleNegation(),globalThis.WaffleI18n?.locale?.(),doc.pcbDrawing?.sourceFill,doc.pcbDrawing?.sourceHatchSignature,doc.pcbDrawing?.pourSignatureVersion,
    globalThis.WaffleSTEPImport?.assetsLoaded(),globalThis.WaffleMCADStep?.current(doc)?.digest,globalThis.WafflePartModels?.changes?.()||0];
  const surroundings=doc=>JSON.stringify([...unrecorded(doc),...READ_MODULES.filter(name=>globalThis[name])]);
  // The first findings of each rule: what drc() lists with the smaller limit (its counts are of every finding).
  function firstOfEach(all,limit){
    const listed=new Map();
    return {...all,violations:all.violations.filter(v=>{const n=(listed.get(v.ruleId)||0)+1;listed.set(v.ruleId,n);return n<=limit;})};
  }
  const fullyChecked=result=>result.complete!==false&&!result.unassessed?.length;
  // One raw physical DRC for the release gate and the Output Jobs report.
  // The gate counts active findings and the report retains the waived findings separately.
  // raw is the check itself, for a second reader of the same board (kept: its owner, release.js, has proved that it would
  // be the same now). keep: the most findings per rule a later reader lists. A kept check that listed fewer is not used.
  function reportInput(doc,options={}){
    const project=options.project,limit=options.limit??2000;
    let raw=options.kept;
    if(!(raw?.limit>=limit)){
      const defs=new Map(project.library.map(d=>[d.id,d])),rules=stored(doc,project)||defaults(),host=options.cache;let cached,conn=null;
      if(globalThis.WaffleConnectivity)conn=()=>host?(host.connections||=WaffleConnectivity.inspect(doc,defs,undefined,{project})):(cached||=WaffleConnectivity.inspect(doc,defs,undefined,{project}));
      const most=options.keep>limit?options.keep:limit;
      raw={limit:most,all:checkBoard(doc,defs,rules,{connections:conn,project,limit:most,checkMode:"all",tell:options.tell})};
    }
    const all=raw.limit===limit?raw.all:firstOfEach(raw.all,limit);
    const W=globalThis.WaffleDRCWaivers,hasWaivers=Array.isArray(doc.drcWaivers)&&doc.drcWaivers.length>0;
    const split=hasWaivers&&W?.apply?W.apply(doc,all):null;
    const warnings=hasWaivers&&!W?.apply?["DRC waivers are not loaded: waived violations are counted."]:[];
    return {raw,all,result:split?split.result:all,waived:split?.waived||[],warnings};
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
    // The width limits a track is held to ({net, layer, at}) as {min, preferred, max}: those of its Width rule and its pair rule.
    resolve.trackWidth=o=>{
      const a=objectFor(R,o),{pair,width}=R.trackWidth(a),layer=o.layer||"Top";
      if(!pair)return resolve("width",o);
      const c=constraint(pair,layer,null,board,R.profiles),w=width&&constraint(width,layer,null,board,R.profiles);
      const min=Math.max(c.widthMin??0,w?.min??0),max=Math.min(c.widthMax??Infinity,w?.max??Infinity);
      const preferred=c.widthPreferred??c.widthMin??null;
      return {...c,...(w&&{ruleName:c.ruleName+" and "+w.ruleName}),min,preferred:preferred&&Math.max(min,Math.min(max,preferred)),max:max<Infinity?max:null};
    };
    // The gap that stands in between the two tracks of a pair where no Clearance rule governs them (pairClearance), or null.
    resolve.pairClearance=(name,layer)=>{
      const p=R.pairs.get(name),held=p&&pairClearance(R,board);if(!held)return null;
      const [a,b]=[p.positive,p.negative].map(net=>copperSubject({kind:"track",net,layer},null,"track"));
      return held.free(a,b)?held.limit(p,layer).gap:null;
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
  const {closestSegments,inRing,orient,pointSegmentDistanceSquared,projectPointOnSegment:project}=globalThis.WaffleGeometry;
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
  // An arc track is held as chords no farther than CHORD from its arc. Each chord keeps the arc: {c, r, bulge}, bulge being
  // how far the arc really leaves its chords.
  const CHORD=.001;
  function trackArc(curve,pts,parent){
    const c=parent?A.world(curve.c,parent):curve.c;let bulge=0;
    for(let n=1;n<pts.length;n++)bulge=Math.max(bulge,curve.r-Math.hypot((pts[n-1][0]+pts[n][0])/2-c[0],(pts[n-1][1]+pts[n][1])/2-c[1]));
    return {c,r:curve.r,bulge};
  }
  // (Straight tracks have arc: null, so that all track features are of one shape: reading several is slower.)
  function trackFeature(base,core,radius,arc){
    const [p,q]=core,m=arc?radius+arc.bulge:radius;
    return {...base,core,radius,box:[Math.min(p[0],q[0])-m,Math.min(p[1],q[1])-m,Math.max(p[0],q[0])+m,Math.max(p[1],q[1])+m],arc};
  }
  // The distance along the arcs between two sides p-q and s-t, each a segment or, with an arc e or f, the part of the arc on
  // it. Asked of many pairs of a dense board: it makes no lists.
  function sideGap(p,q,e,s,t,f){
    let d=Math.min(toSide(p[0],p[1],s,t,f),toSide(q[0],q[1],s,t,f),toSide(s[0],s[1],p,q,e),toSide(t[0],t[1],p,q,e));
    // Besides at an end, an arc is closest in line with the other centre, or square to the other side.
    if(e)d=Math.min(d,fromArc(p,q,e,s,t,f));
    return f?Math.min(d,fromArc(s,t,f,p,q,e)):d;
  }
  function fromArc(p,q,e,s,t,f){
    let x,y;
    if(f){x=f.c[0]-e.c[0];y=f.c[1]-e.c[1];}
    else{const at=project(e.c,s,t);x=at[0]-e.c[0];y=at[1]-e.c[1];}
    const l=Math.hypot(x,y);if(!l)return Infinity;
    x*=e.r/l;y*=e.r/l;
    const d=onArc(p,q,e,x,y)?toSide(e.c[0]+x,e.c[1]+y,s,t,f):Infinity;
    return f&&onArc(p,q,e,-x,-y)?Math.min(d,toSide(e.c[0]-x,e.c[1]-y,s,t,f)):d;
  }
  // Whether the point (x, y) from e's centre, on its circle, is on the part over the chord p-q.
  function onArc(p,q,e,x,y){
    const mx=(p[0]+q[0])/2-e.c[0],my=(p[1]+q[1])/2-e.c[1];
    return x*mx+y*my>=mx*mx+my*my;
  }
  function toSide(x,y,p,q,e){
    if(e){
      const dx=x-e.c[0],dy=y-e.c[1],l=Math.hypot(dx,dy);
      return l&&onArc(p,q,e,dx*e.r/l,dy*e.r/l)?Math.abs(l-e.r):Math.min(Math.hypot(x-p[0],y-p[1]),Math.hypot(x-q[0],y-q[1]));
    }
    return Math.sqrt(pointSegmentDistanceSquared(x,y,p[0],p[1],q[0],q[1]));
  }
  // The gap between two features (no compounds) along their arcs, where they have one.
  function arcGap(a,b){
    const na=sideCount(a),nb=sideCount(b);let d=Infinity;
    for(let i=0;i<na;i++)for(let j=0;j<nb;j++)d=Math.min(d,sideGap(sideA(a,i),sideB(a,i),a.arc,sideA(b,j),sideB(b,j),b.arc));
    return Math.max(0,d-a.radius-b.radius);
  }
  // Gap between features, either of which may be a compound of convex pieces. An arc's chords decide where the gap is;
  // when their distance is too close to the limit for them to tell which side it is on, the arc gives the distance.
  // slack: how far the arcs of two features leave their chords, MAX_SLACK at most: a distance further from the limit needs no
  // look at them.
  const MAX_SLACK=2*CHORD+EPS;
  const arcSlack=(a,b)=>(a.arc?a.arc.bulge:0)+(b.arc?b.arc.bulge:0);
  const nearLimit=(d,limit,slack)=>slack>0&&d>0&&Math.abs(d-limit)<=slack+EPS;
  function pieceGap(a,b,limit){
    const g=chordGap(a,b,limit);
    if(!(Math.abs(g.d-limit)<=MAX_SLACK)||!nearLimit(g.d,limit,arcSlack(a,b))||boreGap(a,b)||boreGap(b,a))return g;
    let d=Infinity;
    if(!a.pieces&&!b.pieces)d=arcGap(a,b);
    else for(const p of a.pieces||[a])for(const q of b.pieces||[b])d=Math.min(d,arcGap(p,q));
    return {d,at:g.at,...(g.pa&&{pa:g.pa,pb:g.pb})};
  }
  function chordGap(a,b,limit){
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
  // Two features in an order the board's order of objects does not change: by the id of their object, then by
  // their place in it. pairGap measures in that order, for a distance's last bits and the point where two shapes
  // overlap depend on which is measured from.
  const inOrder=(a,b)=>a.id<b.id||a.id===b.id&&a.obj<=b.obj;
  const pairGap=(a,b,limit)=>inOrder(a,b)?pieceGap(a,b,limit):pieceGap(b,a,limit);
  // Which place of a pair of objects is reported, for the check and the certificate store: the closest, and of
  // equally close ones (the strokes of a text that a track crosses are all at 0 mm) the least x, then the least y;
  // at one point (two vias with a land on every layer) the features listed first in their objects, which list their
  // lands from the top. Never the first one visited: that depends on the grid, and so on which part of the board is
  // checked. No two places of a pair rank the same, so neither do two rules.
  // x, y: {d, at, first, second}; first, second: the features' places, in the order of inOrder.
  const rank=(x,y)=>x.d-y.d||(x.at?0:1)-(y.at?0:1)||(x.at?x.at[0]-y.at[0]||x.at[1]-y.at[1]:0)||
    x.first-y.first||x.second-y.second;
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
      ring=Math.min(ring,WaffleResolvedLand.wallRing({core:shape.core,r:shape.radius},axis,drillRadius));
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
  // A filled outline as one feature, in a list (empty where cutouts leave nothing): its convex pieces grown by radius, or
  // for an exact region with cutouts its edges (the outer ones grown by edge) with the rings pieceGap tests containment in.
  // pts: the outline in board coordinates. null when the outline is not a simple polygon.
  function filled(base,i,pts,parent,radius,edge){
    if(i.regionShape&&!globalThis.WaffleBoardShape&&typeof require==="function")require("../../kernel/geometry/board-shape-core.js");
    const S=globalThis.WaffleBoardShape,exact=i.regionShape&&S?.regionOf(i);
    if(exact?.cutouts?.length){
      const project=loop=>{
        const points=S.flattenContour(loop,.001);
        return parent?points.map(p=>A.world(p,parent)):points;
      };
      const regions=WaffleGeometryMaterial.regionAreas(exact).map(({outer,holes})=>({outer:project(outer),holes:holes.map(project)}));
      const pieces=regions.flatMap(({outer,holes})=>[...edges(outer).map(core=>bare(core,edge)),
        ...holes.flatMap(loop=>edges(loop).map(core=>bare(core,0)))]);
      return pieces.length?[{...compound(base,pieces),regions}]:[];
    }
    const pieces=fillPieces(pts);
    return pieces&&[compound(base,pieces.map(piece=>bare(piece,radius)))];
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
  // that keeps both (board-edit.js after an edit); otherwise the board is read.
  function staleTeardrops(doc,defs,o){
    const drops=o?.drops||(doc.items||[]).filter(i=>i.kind==="graphic"&&i.teardrop===true);
    if(!drops.length)return [];
    const byId=o?.byId||new Map(doc.items.map(i=>[i.id,i])),out=[];
    for(const t of drops){
      const reason=teardropFault(t,byId,doc,defs);
      if(reason)out.push({id:t.id,reason,at:Array.isArray(t.points?.[0])?t.points[0].slice():null,layer:t.layer,net:t.net||"",locked:t.locked===true});
    }
    return out;
  }
  function teardropFault(t,byId,doc,defs){
    const poly=t.points,net=t.net||"";
    if(!Array.isArray(poly)||poly.length<3)return "its outline is invalid";
    const tr=byId.get(t.teardropTrack);
    const path=tr?.points;
    if(!tr||tr.kind!=="track"||!Array.isArray(path)||path.length<2)return "its track was removed";
    if((tr.net||"")!==net)return "its track changed net";
    if(tr.layer!==t.layer)return "its track changed layer";
    // teardrops.js outlines run flank, tail (two points on the track edges), flank: the tail's
    // midpoint lies on the track centreline and both flanks start inside the land.
    const n=poly.length,tail=n%2===0&&n>=4?mid(poly[n/2-1],poly[n/2]):null,TOL=2e-3;
    const near=(p,line,tol)=>{for(let k=1;k<line.length;k++)if(dist(p,project(p,line[k-1],line[k]))<=tol)return true;return false;};
    if(tail?!near(tail,path,TOL):![[path[0],path[1]],[path.at(-1),path.at(-2)]].some(([p,q])=>polygonDistance(p,q,poly)<=(tr.width||0)/2+1e-3))return "its track moved";
    const anchor=String(t.teardropAnchor??"");
    if(anchor.includes("@")){
      const s=byId.get(anchor.slice(0,anchor.indexOf("@")));
      const line=s?.points;
      if(!s||s.kind!=="track"||!Array.isArray(line))return "its junction track was removed";
      if((s.net||"")!==net||s.layer!==t.layer)return "its junction track changed net or layer";
      return [poly[0],poly.at(-1)].every(p=>near(p,line,(s.width||0)*.7+TOL))?null:"its junction track moved";
    }
    let axis,r,padNet,span,hole,part=null;
    const k=anchor.indexOf(":"),it=k<0?byId.get(anchor):byId.get(anchor.slice(0,k));
    if(!it)return "its pad or via was removed";
    if(k<0){
      if(it.kind!=="via"&&it.kind!=="pad")return "its pad or via was removed";
      const at=[it.x,it.y];axis=[at,at];r=it.kind==="via"?(it.diameter||0)/2:Math.min(it.w||0,it.h||0)/2;if(it.kind==="pad")axis=WaffleResolvedLand.spine(it)?.axis||axis;padNet=it.net||"";span=layerSpan(it,null);hole=it;
    }else{
      const number=anchor.slice(k+1),pad=it.kind==="part"&&A.placedFootprint(defs,it)?.pads?.find(p=>String(p.number)===number);
      if(!pad)return "its pad was removed";
      const at=A.world([pad.x,pad.y],it);axis=WaffleResolvedLand.spine(pad,it)?.axis||[at,at];r=Math.min(pad.w||0,pad.h||0)/2;
      padNet=(it.pinNets&&own(it.pinNets,pad.number)?it.pinNets[pad.number]:pad.net)||"";span=layerSpan({...pad,kind:"pad"},it);hole=pad;part=it;
    }
    if(padNet!==net)return "its pad or via changed net";
    const li=copperIndex(t.layer);
    if(!span||li==null||li<span[0]||li>span[1]||WaffleLayers.holeLayers(hole,part,doc)?.includes(t.layer)===false)return "its pad or via is no longer on "+layerLabel(t.layer);
    if([poly[0],poly.at(-1)].some(p=>A.nearSegment(p,axis[0],axis[1])>r+TOL))return "its pad or via moved";
    return null;
  }
  // A board row as a plain object, for {...row}: a worker's board can be packed (WafflePackedBoard).
  const plainRow=row=>globalThis.WafflePackedBoard.plain(row);
  function layerSpan(i,parent,kind=i.kind) {
    return kind==="via" ? WaffleLayers.copperSpan(i) || [0,127] : sideSpan(WaffleLayers.padLayer(parent,i),true);
  }
  // Whether the land of a via is not one circle through all its layers: free or a component's, it has a feature on each.
  const copperNet=(i,parent)=>(i.kind==="pad"||i.kind==="via"?WafflePCBAppearance.padNet(i,parent):i.net)||"";
  // Common rule-query subject for a physical copper feature, independent of the checker or pour solver.
  // (outlined false: without a pour's box, for scopes that do not read it.)
  function copperSubject(i,parent,kind,at,outlined=true,span=layerSpan(i,parent)){
    const net=copperNet(i,parent);
    if(!kind){const drawn=i.kind;kind=drawn==="polygon"||drawn==="pad"||drawn==="via"?drawn:i.fill?i.fillRect?"fill":"region":i.arc?"arc":"track";}
    const ck=kind==="pad"?i.drill>0?"th":"smd":kind==="polygon"?"poly":kind;
    const o={id:parent?.id||i.id,item:i,parent,net,layer:i.layer||null,span,component:parent?.ref,kind,ck};
    if(parent)o.part=parent;
    if(kind==="pad")Object.assign(o,{pin:i.number!=null?String(i.number):undefined,drill:i.drill||0,plated:i.plated!==false,padKind:ck});
    else if(kind==="via")Object.assign(o,{drill:i.drill||0,diameter:i.diameter});
    else if(kind==="polygon"){
      o.polygon=i.name||"";
      const points=outlined&&(i.points||i.outline);if(points?.length){o.box=A.bounds(points);o.at=points[0];}
      else if(outlined&&i.bounds)o.box=i.bounds;
    }
    else if(kind==="track"||kind==="arc")o.width=i.width;
    else if(i.teardrop||String(i.groupId).startsWith("teardrop:"))o.teardrop=true;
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
  // Every hole and land of a footprint is a pad's here; row: the footprint's own row of a hole, which may be a via's.
  // options.copperOnly: the copper and the holes alone (pour clearance), copper text left out.
  // options.lists: false: without the lists of tracks, vias, pads and testpoints; copper text is kept.
  // options.project: the project text resolves its fields in (copper text).
  function extract(doc,defs,options={}){
    const geo={copper:[],tracks:[],vias:[],holes:[],bores:[],pads:[],testpoints:[],silk:[],unassigned:0,excluded:0,silkText:0,overlay:0,objects:0};
    const physical=options.physical===true, copperOnly=options.copperOnly===true, holesOnly=options.holesOnly===true, noSilk=copperOnly||options.silk===false, lists=!copperOnly&&options.lists!==false;
    // options.stackKeys: {layers, regions}, the board's copper layers and regions (WaffleLayers.regionsOf), which the caller
    // keeps until the board's own fields change (doc may be a part of its board).
    const VS=globalThis.WaffleViaStack,stackKeys=options.stackKeys??{},stackLayers=()=>stackKeys.layers??=boardLayers(doc,defs);
    const regions=stackKeys.regions===undefined?stackKeys.regions=WaffleLayers.regionsOf(doc):stackKeys.regions;
    const spanName=sp=>sp[0]===sp[1]?layerLabel(sp[0]===0?"Top":sp[0]===127?"Bottom":"Inner "+sp[0]):sp[0]===0&&sp[1]===127?layerLabel("Multi"):layerLabel(sp[0]===0?"Top":"Inner "+sp[0])+"–"+layerLabel(sp[1]===127?"Bottom":"Inner "+sp[1]);
    function copper(i,parent,slot,padCount,kind=i.kind,row=i){
      const partVia=!!parent&&row.kind==="via";
      const {drill}=i;
      if(holesOnly&&!(drill>0))return;
      // A drilled pad on a layer the board does not have (a name no layer has) is a hole through it; one
      // put on a non-copper layer of the board (a mechanical layer) is not copper.
      const PCB=globalThis.WafflePCBAppearance,authored=layerSpan(i,parent,kind);
      // A component's via goes through the layers of a free via with its fields, and has the lands of one.
      const via=partVia&&authored&&authored[0]!==authored[1]?{...plainRow(i),kind:"via",diameter:i.diameter??i.w}:null,named=via?layerSpan(via,parent):authored;
      const sp=named||(kind==="pad"&&drill>0&&!WaffleLayers.keys([]).includes(WaffleLayers.padLayer(parent,i))?[0,127]:null);if(!sp)return;
      const obj=geo.objects++;
      const subject=copperSubject(i,parent,kind==="track"?undefined:kind,undefined,true,sp),{id,net}=subject;
      const what=kind==="track"?"Track":kind==="via"?"Via":"Pad "+(parent?parent.ref+"-":"")+(i.number||"?");
      const label=what+" ("+spanName(sp)+")"+(net?" "+net:"");
      // The lands are on the layers the hole meets in its board region (here; null for all of them). The hole itself is
      // drilled through all of its span and can reach over the region's edge, so copper keeps clear of its wall on the
      // other layers (beyond).
      const here=regions&&kind!=="track"?WaffleLayers.holeLayers(via??i,parent,doc,regions):null;
      const base={...subject,obj,label,...(partVia&&{ck:"via"}),...(here&&{here})};
      if((physical||options.padSlots)&&kind==="pad"&&Number.isSafeInteger(slot))base.padIndex=slot;
      if(kind==="track"){
        const width=subject.width??i.width,points=WaffleGeometryCurves.pathPoints(i,CHORD),pts=parent?points.map(p=>A.world(p,parent)):points;
        const curve=!i.fill&&i.arc?A.pathArc(i):null,arc=curve&&trackArc(curve,pts,parent);
        if(lists&&!parent&&!slot)geo.tracks.push({...base,item:i,points:pts,arc,width,at:pts.length>1?mid(pts[0],pts[1]):pts[0]});
        if(!net)geo.unassigned++;
        if(!(width>0)||pts.length<2){geo.excluded++;return;}
        for(let n=1;n<pts.length;n++)geo.copper.push(trackFeature(base,[pts[n-1],pts[n]],width/2,arc));
        if(i.closed&&!A.same(pts[0],pts.at(-1)))geo.copper.push(trackFeature(base,[pts.at(-1),pts[0]],width/2,null));
        return;
      }
      const center=PCB.padCenter(i,parent);base.at=center;
      if(!holesOnly&&options.planeHoles&&drill>0){
        base.planeHole=feature({at:center},PCB.padDrillCore(i,parent,center),drill/2);
      }
      const fabTP=parent?.padFabTestpoints?.[i.number]??i.fabTestpoint;
      if(!holesOnly&&lists&&fabTP)geo.testpoints.push({...base,item:fabTP===i.fabTestpoint?i:{...plainRow(i),fabTestpoint:fabTP}});
      // The layers where a part of the wall of its drill is past its land, or all of it: that wall is copper of its net
      // there (WaffleResolvedLand.bare), a feature marked wall, or a piece of its land's (exposed). It has no void, as a land
      // has at its drill: copper of another net wholly inside the hole is on it too.
      const bare=holesOnly||!(drill>0)?[]:WaffleResolvedLand.bareLayers(via??i,parent,stackLayers,doc),bareAt=bare.map(copperIndex);
      const open=([from,to])=>bareAt.some(k=>from<=k&&k<=to);
      const beyond=here&&drill>0&&!holesOnly?WaffleLayers.holeBeyond(via??i,parent,stackLayers(),here):[];
      // Where the hole has no copper round it (WaffleResolvedLand.bores), other copper across it is drilled away.
      const bore=(axis,p)=>{
        for(const {span,r} of WaffleResolvedLand.bores(p,parent,stackLayers,here||null))
          geo.bores.push(feature({...base,ck:"hole",plated:false,item:i,span,backdrill:p.kind==="via",...(parent&&{row}),...(options.planeHoles&&{planeHole:feature({at:center},axis,r)})},axis,r));
      };
      if(kind==="via"){
        const {diameter}=i;
        if(lists&&!parent&&!holesOnly)geo.vias.push({...base,span:here?.length?[copperIndex(here[0]),copperIndex(here.at(-1))]:sp,item:i});
        // Via stacks (viastack.js): the ring is checked on the smallest land of the span.
        const land=here&&!here.length?0:i.stackMode&&VS?VS.minDiameter(i,here??stackLayers()):diameter;
        if(drill>0)geo.holes.push(feature({...base,ck:"hole",item:i,ring:land>0?(land-drill)/2:null,what:"Via"},[center],drill/2));
        if(holesOnly)return;
        bore([center],i);
        if(!net)geo.unassigned++;
        const copperVia=drill>0?{...base,bore:drill/2}:base;
        if((here||VS)&&WaffleLayers.landsApart(i,here)){
          for(const layer of here??stackLayers()){
            const idx=copperIndex(layer),land=VS?VS.padOn(i,layer):{diameter,shape:"round"};
            if(bareAt.includes(idx)){geo.copper.push(feature({...base,span:[idx,idx],wall:true},[center],drill/2));continue;}
            if(!(land.diameter>0))continue;
            const g=padCore({w:land.diameter,h:land.diameter,shape:land.shape},center,0);
            if(g)geo.copper.push(feature({...copperVia,span:[idx,idx]},g.core,g.radius));
          }
        }else geo.copper.push(bare.length?feature({...base,wall:true},[center],drill/2):feature(copperVia,[center],diameter/2));
        for(const layer of beyond)geo.copper.push(feature({...base,layer,span:sideSpan(layer),wall:true},[center],drill/2));
        return;
      }
      // The pad's physical drill spans the stack. Each authored land belongs only to its copper layer.
      let lands=named?[i]:[];
      if(named&&WaffleLayers.landsApart(via??i,here)){
        const own=WaffleLayers.padLayer(parent,i),layers=sp[0]===sp[1]?!here?[i.layer]:here.includes(own)?[own]:[]
          :here??stackLayers().filter(layer=>sp[0]<=copperIndex(layer)&&copperIndex(layer)<=sp[1]);
        lands=layers.map(layer=>{
          return {...plainRow(WaffleResolvedLand.effective(via??i,layer)),kind,layer};
        });
      }
      const widths=lands.filter(p=>!p.holeOnly&&p.w>0&&p.h>0).map(p=>Math.min(p.w,p.h));
      const size=widths.length?Math.min(...widths):0,{plated}=base;
      if(drill>0){
        const axis=PCB.padDrillCore(i,parent,center);
        if(!holesOnly)bore(axis,via??i);
        // A component's via has a ring when its own size or one of its lands is wider than the hole: that of its smallest
        // land, 0 or less where a land is no wider than the hole or there is none. An ordinary pad with such a land has none,
        // nor has a via whose region has none of its layers (Layer Availability reports it).
        const wide=partVia?Math.max(Math.min(i.w,i.h),...widths):size;
        const ring=!plated||drill>=wide-EPS||here&&!here.length?null
          :!widths.length?0
          :axis.length===2?slotRing(axis,drill/2,lands,parent):(size-drill)/2;
        geo.holes.push(feature({...base,span:WaffleLayers.holeSpan(via??i,parent)??sp,ck:"hole",item:i,ring,
          what:"Pad",...(parent?{padIndex:slot,padCount,row}:null)},axis,drill/2));
      }
      if(!net&&lands.some(p=>p.w>0&&p.h>0&&!WaffleResolvedLand.taken(i,p)))geo.unassigned++;
      if(holesOnly)return;
      // The drill (round or slotted) is void in every land, as for a via's bore. An unplated land is
      // copper of the pad's net (none when the pad has none), as connectivity.js sees it, so a track of
      // another net is a clearance hit and a short; its lands are not joined by a barrel there.
      const bored=drill>0?{bore:drill/2,boreAxis:PCB.padDrillCore(i,parent,center)}:null;
      const wall=(face,at,mark)=>feature({...face,at,...mark},bored.boreAxis,drill/2),bareWall=face=>geo.copper.push(wall(face,center,{wall:true}));
      for(const land of lands){
        const face=land===i?base:{...base,layer:land.layer,span:sideSpan(land.layer)};
        if(land.holeOnly||!(land.w>0&&land.h>0)){
          // (On a side it is back-drilled from, the mask opens round that hole.)
          if(lists&&drill>0)geo.pads.push(feature({...face,parent,item:land,maskOnly:true},[center],(via&&WaffleLayers.backdrillOn(via,land.layer)?.drill||0)/2));
          if(open(face.span))bareWall(face);
          continue;
        }
        if(WaffleResolvedLand.taken(i,land)){if(open(face.span))bareWall(face);continue;}
        const {at,angle:turn,mirror}=WaffleResolvedLand.place(land,parent);
        const shape=padCore(land,at,turn,0,mirror);
        const pad={...face,at,parent,item:land};
        let f=shape&&feature(pad,shape.core,shape.radius);
        if(f&&WaffleResolvedLand.shape(land.shape,land.w,land.h)==="custom"){
          const pieces=fillPieces(shape.core);
          f=pieces?compound(pad,pieces.map(core=>feature(pad,core,0))):null;
        }
        if(!f){geo.excluded++;continue;}
        if(lists)geo.pads.push(f);
        // (The rules ask about the whole pad, whichever of its lands it is.)
        const {item}=base,solid=f.pieces?compound(f,f.pieces.map(q=>({...q,item,...bored}))):feature({...face,at,...bored},shape.core,shape.radius);
        geo.copper.push(open(face.span)?compound({...solid,exposed:true},[...solid.pieces??[solid],wall(face,at)]):solid);
      }
      // (The other layers of the drill: those a pad's one land is not on.)
      const landed=lands.map(land=>land===i?sp:sideSpan(land.layer));
      for(const layer of [...bare.filter((_,n)=>!landed.some(([from,to])=>from<=bareAt[n]&&bareAt[n]<=to)),...plated?beyond:[]])bareWall({...base,layer,span:sideSpan(layer)});
    }
    // A component's via is a pad of the component. To the scopes of Clearance rules it is a via, as to a pour, and each of
    // its features holds itself as one (asVia: clearanceSubject), on the layer `via` itself names, as a free one's do.
    function componentVia(i,parent,slot,padCount,kind,via){
      const lists=[geo.copper,geo.holes,geo.bores,geo.pads],from=lists.map(list=>list.length);
      copper(i,parent,slot,padCount,kind,via);
      lists.forEach((list,k)=>{for(const f of list.slice(from[k])){
        const {id,obj,label,span,ck,at,core,radius,box}=f;
        f.asVia={...copperSubject(via,parent,"via",at,true,span),id,obj,label,ck,core,radius,box};
      }});
    }
    function silk(item,layer,owner,parent,label){
      const C=WaffleGeometryCurves, width=Math.max(0,item.width||0), r=width/2;
      const source=item.regionShape&&!globalThis.WaffleBoardShape?{...plainRow(item),regionShape:null}:item;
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
        const side=layer==="Silk"?0:127,base={obj,id:owner,group:owner,free:!parent,layer,side,net:"",span:[side,side],label,...(parent&&{art:item,of:parent})};
        // A filled overlay graphic is ink over its whole area, as Altium's overlay regions are.
        const area=item.fill&&filled(base,item,points,parent,r,r);
        if(area){geo.silk.push(...area);return;}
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
        const base={...copperSubject(source,parent,"text"),...(parent&&{art:{number:placed.member.join(":")}}),obj,layer,span:[idx,idx],
          label:"Text "+JSON.stringify(source.text)+(parent?" "+parent.ref:"")+" ("+layerLabel(layer)+")"};
        const ink=textInk(base,lettered.ink);
        geo.copper.push(...ink.strokes,...ink.glyphs);
      }
    }
    function shape(s,parent,index){
      if(s.keepout||s.cutout)return;
      const layer=WaffleLayers.shapeLayer(parent,s);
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
      const sp=layerSpan({kind:"region",layer:i.layer,drill:i.drill},parent);if(!sp)return;
      const net=i.net||"",obj=geo.objects++;
      const pts=parent?i.points.map(p=>A.world(p,parent)):i.points;
      const subject=copperSubject(i,parent,i.fillRect?"fill":"region",pts[0]),kind=subject.kind;
      const base={...subject,obj,label:(subject.teardrop?"Teardrop":kind==="fill"?"Copper fill":"Copper region")+" ("+spanName(sp)+")"+(net?" "+net:""),region:true};
      if(!net)geo.unassigned++;
      const r=Math.max(0,(i.width||0)/2);
      const area=filled(base,i,pts,parent,r,i.strokeOutline?r:0);
      if(area){geo.copper.push(...area);return;}
      // Not a simple polygon: check its outline and report it as unchecked fill.
      geo.excluded++;
      if(physical)return;
      for(let n=0;n<pts.length;n++)geo.copper.push(feature(base,[pts[n],pts[(n+1)%pts.length]],r));
    }
    for(const item of options.items??doc.items) {
      const {kind}=item;
      if(holesOnly&&!["via","pad","part"].includes(kind))continue;
      if(kind==="track"||kind==="via"||kind==="pad")copper(item,null,null,undefined,kind);
      else if(kind==="graphic"&&item.keepout!==true){
        if(SILK.has(item.layer))silk(item,item.layer,item.id,null,"Overlay line ("+layerLabel(item.layer)+")");
        else if(copperIndex(item.layer)!=null||item.layer==="Multi"){if(item.points&&!item.fill&&item.width>0)copper({...plainRow(item),kind:"track"},null,"graphic");else if(item.fill&&item.points?.length>2)region(item,null);else geo.excluded++;}
      }
      else if(kind==="label"){
        if(SILK.has(item.layer))geo.silkText++;
        else copperTexts(item);
      }
      else if(kind==="part") {
        const fp=A.placedFootprint(defs,item,doc);
        (fp?.pads||[]).forEach((p,n,pads)=>{if(!holesOnly||p.drill>0)(p.kind==="via"&&!physical?componentVia:copper)({...p,kind:"pad"},item,n,pads.length,"pad",p);});
        if(holesOnly)continue;
        // Each shape with the net its copper has, so other nets keep their clearance from a net tie's bridge and from a
        // pad's own tab.
        WaffleLandContours.partShapes(item,defs,doc).forEach((s,j)=>shape(s,item,j));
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
        const source=item.regionShape&&!S?{...plainRow(item),regionShape:null}:item;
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
        const layer=WaffleLayers.shapeLayer(item,s)??s.layer??(s.style==="silk"?(item.layer==="Bottom"?"Bottom silk":"Silk"):null);
        collect(s,layer,item,item,"shape:"+n);
      });
      if(!textOnly)(fp.pads||[]).forEach((pad,n)=>collect(pad,WaffleLayers.padLayer(item,pad)??pad.layer,item,item,"pad:"+n));
      if(!PCB)continue;
      for(const row of PCB.partText(doc,item,def))
        collect(row.text,row.text.layer,item,null,row.kind==="annotation"?"label:"+row.index:"reference");
    }
    return {features,unavailable};
  }
  // Authoring checks use the rules' mask expansion rather than output-job defaults.
  function legendMaskCheck(doc,defs,R,ink,flag,notes,skip){
    if(!ink.length)return 0;
    const M=globalThis.WaffleMaskOpenings,PCB=globalThis.WafflePCBAppearance;
    if(!M||!PCB){skip("silkToMask","Legend-to-mask clearance needs the solder mask openings module");return 0;}
    const policy={maskExpansion:DEFAULT_SOLDER},openings=[],regions=WaffleLayers.regionsOf(doc),growth=coverlayGrowth(R);
    let maxExpansion=0;
    function padFeature(subject,profile){
      if(!(profile?.w>0&&profile.h>0))return null;
      const {core,r}=M.openingShape(profile,subject.at);
      return openingFeature(subject,{core,radius:r},profile.shape==="custom");
    }
    function collect(pad,parent,padIndex){
      if(!(pad.w>0&&pad.h>0))return;
      const layer=WaffleLayers.padLayer(parent,pad);
      for(const [face,outer,coverlay] of M.facesIn(M.regionOf(regions,pad,parent),pad,parent,true)){
        const side=face==="Top"?0:127;
        const effective=M.padLand(pad,outer), land=M.placedProfile(effective,parent), place=WaffleResolvedLand.place(effective,parent);
        const subject={...copperSubject(pad,parent,"pad",place.at),item:pad,part:parent,
          net:PCB.padNet(pad,parent)||"",layer,side,padIndex,
          label:"Pad "+(parent?parent.ref+"-":"")+(pad.number||"?")+" ("+layerLabel(face)+")"};
        const rule=R.first("solderMask",{...subject,layer:face,span:[side,side]});
        const own=M.pad(pad,parent,face,{find:()=>rule}),mask=coverlay?M.inCoverlay(own,growth):own;
        if(!mask)continue;
        const expansion=mask.ownExpansion??mask.ruleExpansion??policy.maskExpansion;
        const opening=padFeature(subject,M.aperture(mask,land,policy));
        const copper=pad.plotLand===true||!WaffleResolvedLand.taken(pad,effective)?padFeature(subject,land):null;
        // Native rules offset the copper outline by the authored expansion.
        // Explicit mask rules measure to the opening's actual flashed shape.
        const legacy=(mask.open||mask.ownExpansion!=null||!mask.ruleTent)&&M.expandPad(land,expansion)?copper:null;
        if(!opening&&!legacy)continue;
        const box=opening&&legacy?opening.box.map((x,i)=>i<2?Math.min(x,legacy.box[i]):Math.max(x,legacy.box[i])):(opening||legacy).box;
        openings.push({subject,box,side,coverlay,legacy,expansion,opening,exposed:opening&&copper?(expansion<0?opening:copper):null});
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
      const offset=rule.exposedCopper==null?pad.expansion:0,least=R.least(rule.gap);
      const surface=rule.exposedCopper==null?pad.legacy:rule.exposedCopper?pad.exposed:pad.opening;
      if(!surface||rule.gap+offset<=0)return;
      const separation=pieceGap(text,surface,least+offset),actual=Math.max(0,separation.d-offset);
      if(actual+EPS>=least)return;
      const anchor=[text.item.x,text.item.y];
      const textAt=text.parent&&text.slot!=="reference"?A.world(anchor,text.parent):anchor;
      const legendPrimitive=surface.padIndex==null?text.slot:(text.slot||"label")+"/pad:"+surface.padIndex;
      flag(rule,{id:text.id,otherId:surface.id,at:separation.at,otherAt:surface.at,actual,required:rule.gap,limit:"min",
        title:text.label+" ↔ "+(rule.exposedCopper?"exposed copper of ":pad.coverlay?"coverlay opening of ":"mask opening of ")+surface.label,
        text:text.item.text,textAt,layer:text.layer,padNumber:surface.pin,padIndex:surface.padIndex,
        ...(legendPrimitive?{subject:{legendPrimitive}}:null)});
    },ink.length);
  }

  // The sides of the board a land (extract's pads) can open the mask on, [0] and [127]: where it is an outer layer. cover:
  // also those with a coverlay and no mask, as [side, true] (WaffleMaskOpenings.facesIn).
  const maskSides=(p,regions,cover)=>{
    const M=regions&&globalThis.WaffleMaskOpenings; // (the regions' module needs it, so they come together)
    return M?M.facesIn(M.regionOf(regions,p.item,p.parent),p.item,p.parent,cover).map(([face,,coverlay])=>[face==="Top"?0:127,coverlay]):
      [p.span[0]===0?[0]:null,p.span[1]===127?[127]:null].filter(x=>x!=null);
  };
  // How far a coverlay opens around a land (rigid-flex.js coverlayGrowth), by the compiled rules.
  const coverlayGrowth=R=>R.first("flexBuild",{})?.coverlayExpansion??.1;
  const noLegend=()=>({features:[],unavailable:0});

  // Uniform-grid broad phase. Calls visit(a,b,i,j) once for each pair whose boxes are within `reach`, a=F[i]
  // before b=F[j] in F. Very large features are compared with every other feature.
  // split: F[0..split) and F[split..) are two sides; only pairs across them are visited, as
  // visit(first side, second side), in the order the whole list visits them, and only the second
  // side is indexed. owner: a Uint32Array, an owner per feature; a pair of one owner is not visited.
  function pairs(F,reach,visit,split=null,owner=null){
    const n=F.length,two=split!=null;if(n<2)return 0;
    const meet=(i,j)=>i<j?visit(F[i],F[j],i,j):visit(F[j],F[i],j,i);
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
      if(ok){for(let k=0;k<p.length;k+=2)meet(p[k],p[k+1]);return p.length/2;}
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
        for(const j of c){if(j<=i||stamp[j]===i)continue;stamp[j]=i;if(same(i,j)||!near(b,F[j].box))continue;candidates++;meet(i,j);}
      }
    }
    for(const i of big){
      const second=i>=first,lo=two&&!second?split:0,hi=second?split:n;
      for(let j=lo;j<hi;j++){
        if(j===i||isBig[j]&&j<i||same(i,j)||!near(F[i].box,F[j].box))continue;
        candidates++;meet(i,j);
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
    const L=globalThis.WaffleLength;if(!L?.netLengths)throw new Error("Net lengths need the length module.");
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
    const matches=(s,read)=>{
      const k=(read?"clearance ":"")+JSON.stringify(s);if(seen.has(k))return seen.get(k);
      const m=R.matcher(s);let hit=false;
      outer:for(const L of lists)for(const o of L)if(m(read?read(o):o)){hit=true;break outer;}
      seen.set(k,hit);return hit;
    };
    for(const r of R.set.list){
      if(!keep(r))continue;
      for(const which of ["scope","scope2"]){const s=r[which];if(allScope(s)||R.diagnostics.some(d=>d.ruleId===r.id&&d.side===which))continue;
        if(!matches(s,r.type==="clearance"?clearanceSubject:null))out.push({id:r.id,name:r.name,type:r.type,which,query:scopeQuery(s),enabled:r.enabled});}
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
    return WaffleKernelHost.pref(key,false)===true;
  }
  function checkSelected(doc,type,options={}){
    const mode=checkMode(options);
    return (!options.types||options.types.includes(type))&&optedIn(type,options)&&!checkOff(doc?.ruleCheckSelection?.[mode],type,()=>stored(doc,options.project));
  }
  // A list of doc.ruleCheckSelection names what is not checked. "width" is the check, switched off by the user or the
  // board's source. "widthDefaults" (an import, altium-rule-conversion.js) is Waffle's unchanged default Width rule: what
  // it governs is not checked for width, what any other rule governs is.
  const WHILE_DEFAULT="Defaults";
  let stock=null;
  function stockRule(rule){
    const text=({id,priority,...r})=>JSON.stringify(Object.keys(r).filter(k=>r[k]!==undefined).sort().map(k=>[k,r[k]]));
    return (stock??=new Set(create().list.map(text))).has(text(rule));
  }
  // Whether only such default rules are in effect, so that nothing is checked. rules(): the board's rule set, or null for the default one.
  function offByDefault(list,type,rules){
    if(!list?.includes(type+WHILE_DEFAULT)||list.includes(type))return false;
    const set=rules()??create(),held=set.list.filter(r=>r.type===type&&ruleActive(set,r));
    return held.length>0&&held.every(stockRule);
  }
  // Whether something on the board is left unchecked so: a default behind an own rule for every object governs nothing.
  function defaultsLeft(list,type,rules){
    if(!list?.includes(type+WHILE_DEFAULT)||list.includes(type))return false;
    const set=rules()??create(),held=set.list.filter(r=>r.type===type&&ruleActive(set,r)).sort((a,b)=>a.priority-b.priority);
    const all=held.find(r=>allScope(r.scope)&&(!TYPES[type].two||allScope(r.scope2)));
    return held.slice(0,all?held.indexOf(all)+1:undefined).some(stockRule);
  }
  const checkOff=(list,type,rules)=>!!list&&(list.includes(type)||offByDefault(list,type,rules));
  /** The checks with a rule in effect that a batch run makes of a board and online checking leaves out by its settings, by type. */
  function onlyInBatch(doc,options={}){
    const online=doc?.ruleCheckSelection?.online;
    if(!online?.length)return [];
    const set=stored(doc,options.project)??create(),selected=(type,checkMode)=>checkSelected(doc,type,{...options,checkMode});
    return [...new Set(set.list.filter(r=>ruleActive(set,r)).map(r=>r.type))].filter(type=>selected(type,"batch")&&!selected(type,"online"));
  }

  // ---------------------------------------------------------------- design rule check
  // The Short-Circuit findings of a connectivity result's shorts, for the rules R holds: flag(rule,
  // finding) takes each. A short is one pair of nets in contact, or the nets an object of no net joins
  // (bridge): marked where its two objects meet when they touch (at), else at each object. Its nets
  // (subject.nets) are part of its key; island, the ids its island's one short had in earlier versions.
  function shortFlags(R,conn,flag){
    const emit=(s,nets,from,to,fromId,toId,fromLabel,toLabel,bridge)=>{
      let rule=null;
      for(const r of R.byType.short){if(nets.some(a=>nets.some(b=>a!==b&&r.m1(netSubject(a))&&r.m2(netSubject(b))))){rule=r;break;}}
      if(rule&&!rule.allowed)flag(rule,{id:fromId,otherId:toId,title:bridge?fromLabel+" (no net)":fromLabel+" ↔ "+toLabel,
        detail:"Short circuit between nets "+nets.join(", ")+(bridge?" through copper of no net":""),at:s.at||from,otherAt:s.at||to,
        subject:{nets,...(s.island?{island:s.island}:null),...(bridge?{bridge:true}:null)}});
    };
    for(const s of conn.shorts){
      // Poured-copper shorts are reported by WaffleDRCPours (drc-pours.js); any non-pour bridge sub-run still reports its own nets.
      if(s.poured){
        if(s.solid)for(const sub of s.solid)emit(s,sub.nets,sub.from,sub.from,sub.fromId,sub.fromId,sub.fromLabel,sub.fromLabel,true);
        continue;
      }
      emit(s,s.nets,s.from,s.to,s.fromId,s.toId,s.fromLabel,s.toLabel,!!s.bridge);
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
  // A finding's subject: the nets of the copper it measured. A finding names its objects by item, and a part's item
  // does not say which of its pads was measured (violationNets reads these).
  const subjectNets=(...measured)=>({nets:[...new Set(measured.map(f=>f.net))].filter(Boolean).sort()});
  const shortFindings=(doc,defs,rules,conn,options={})=>connectionFindings(shortFlags,doc,defs,rules,conn,options);
  const unroutedFindings=(doc,defs,rules,conn,options={})=>connectionFindings(unroutedFlags,doc,defs,rules,conn,options);
  // Which net(s) a board's items and DRC violations belong to: shared by net-scoped DRC and incremental cache updates.
  function updateNetIndex(idx,objects){if(idx&&objects?.size)for(const [id,o] of objects)idx.file(id,o.now?o.live:null);return idx;}
  // sharedOrder: a board order (WaffleSpatial.boardOrder) whose ranks are read in place of its own.
  function itemNetIndex(doc,sharedOrder){
    const byId=new Map(),itemsByNet=new Map(),unassigned=new Set(),parts=new Set(),itemOf=new Map(),partNets=new Map(),ownRank=sharedOrder?null:new Map(),netsOf=globalThis.WaffleEditSummary?.netsOf;
    let nextRank=0,ppn=null;
    const buildPpn=()=>{
      const m=new Map();
      for(const item of parts){
        const ref=item.ref||item.id,pn=item.pinNets;
        if(pn)for(const p in pn)if(own(pn,p)&&pn[p])m.set(ref+"."+p,pn[p]);
      }
      return m;
    };
    const partPinNet={get:k=>(ppn??=buildPpn()).get(k),has:k=>(ppn??=buildPpn()).has(k)};
    const touch=(n,i,add)=>{if(add){let s=itemsByNet.get(n);if(!s)itemsByNet.set(n,s=new Set());s.add(i);}else{const s=itemsByNet.get(n);if(s){s.delete(i);if(!s.size)itemsByNet.delete(n);}}};
    const file=(id,item)=>{
      const oldItem=itemOf.get(id),r=ownRank&&(oldItem!==undefined?ownRank.get(id):nextRank++);
      if(oldItem!==undefined){
        const oldNet=byId.get(id);
        byId.delete(id);ownRank?.delete(id);itemOf.delete(id);
        if(oldNet===null){
          parts.delete(oldItem);
          const pns=partNets.get(id);
          if(pns){partNets.delete(id);for(let k=0;k<pns.length;k++)touch(pns[k],oldItem,0);}
          ppn=null;
        }else if(oldNet)touch(oldNet,oldItem,0);
        else unassigned.delete(oldItem);
      }
      if(!item)return;
      ownRank?.set(id,r);
      itemOf.set(id,item);
      if(item.kind==="part"){
        byId.set(id,null);parts.add(item);ppn=null;
        const pn=item.pinNets;
        if(pn){
          let pns=null;
          for(const p in pn){
            if(!own(pn,p))continue;
            const n=pn[p];
            if(!n)continue;
            if(!pns)pns=[n];else if(!pns.includes(n))pns.push(n);
            touch(n,item,1);
          }
          if(pns)partNets.set(id,pns);
        }
      }else{
        const net=item.net||(netsOf?netsOf(item)[0]:"");
        if(net){byId.set(id,net);touch(net,item,1);}else unassigned.add(item);
      }
    };
    for(const i of doc?.items||[])if(i?.id)file(i.id,i);
    const idx={byId,partPinNet,itemsByNet,unassigned,parts,get rank(){return ownRank??sharedOrder.ranks();},file,update:o=>updateNetIndex(idx,o)};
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
    const nm=/^Net (.+?)(?: between | against | relative to | \(\d+ vias?\)| missing | has |$)/.exec(v.title||"");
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
      return hit?(pn&&!keepUnassigned?{...plainRow(i),pinNets:kept}:i):null;
    };
    const push=i=>{if(!i||seen?.has(i))return;seen?.add(i);const out=i.kind==="part"?filterPart(i):i;if(out)items.push(out);};
    if(seen){
      for(const net of netSet)for(const i of netIndex.itemsByNet.get(net)||[])push(i);
      if(keepUnassigned){for(const i of netIndex.unassigned||[])push(i);for(const i of netIndex.parts||[])push(i);}
      else if(defs?.size)for(const d of defs.values())if(d?.footprint?.pads?.some(p=>p.net&&netSet.has(p.net))){for(const i of netIndex.parts||[])push(i);break;}
      if(netIndex.rank&&items.length>1)items.sort((a,b)=>(netIndex.rank.get(a.id)??Infinity)-(netIndex.rank.get(b.id)??Infinity));
    }else for(const i of doc?.items||[])if(i&&(i.kind==="part"||(i.net&&netSet.has(i.net))||(keepUnassigned&&!i.net)))push(i);
    return WaffleCopper.part(doc,items);
  }
  // WaffleRules.drc(board, defs, rules?, {types, limit, connections, legacyLabels})
  // types: rule types to run (default all). limit: violations kept per rule.
  // connections: a WaffleConnectivity.inspect result, or a function returning one.
  // stats.copperPending: the state of poured copper still waiting for verification: the same board can give another result later.
  // It yields between groups of rule types and nowhere else; who runs the steps decides whether to pause or stop there.
  const drc=(doc,defs,rules,options)=>drain(drcSteps(doc,defs,rules,options));
  function drain(steps){let step;do step=steps.next();while(!step.done);return step.value;}
  function* drcSteps(doc,defs,rules,options={}){
    if(doc?.kind!=="pcb")throw Error("Open a PCB layout to check board rules.");
    const scopeDoc=options.scopeDoc??doc,source=options.compiled?null:stored(scopeDoc,options.project);
    const explicitRules=rules!=null;
    const copperRules=!options.project&&explicitRules&&rules!==source&&(Array.isArray(rules?.list)||Object.keys(rules?.nets||{}).length>0||rules?.defaults?.clearance!==.2)?rules:undefined;
    validate(rules??=options.compiled?.set??source??defaults(),{allowFuture:true,allowUnknown:true});
    const started=now(),set=options.compiled?.set??migrate(rules,options.legacyLabels),
      compiled=options.compiled??compile(set,{doc:scopeDoc,defs,project:options.project,explicit:rules!==source,...(options.store&&{store:options.store})});
    let R=compiled;
    const rawNetFilter=options.netFilter?new Set([...options.netFilter].filter(Boolean)):null;
    // check() is never asked withRefs, so the closure is the set itself.
    const netSet=/** @type {Set<string>} */ (rawNetFilter?(options.expandNets===false?rawNetFilter:expandNetClosure(scopeDoc,defs,compiled,rawNetFilter,options)):null);
    const NET_SKIP=new Set(["silkToSilk","silkToMask","componentHeight","componentClearance","dfaSpacing","modifiedPolygon","solderMaskSliver","fabricationTestpoint","assemblyTestpoint"]);
    const baseTypes=options.types??(netSet?ORDER.filter(t=>!NET_SKIP.has(t)):ORDER);
    const mode=checkMode(options),selection=scopeDoc.ruleCheckSelection?.[mode],off=t=>checkOff(selection,t,()=>set),
      only=options.types||selection||netSet?new Set(baseTypes.filter(t=>!off(t))):null;
    const active=t=>(!only||only.has(t))&&R.byType[t].length>0;
    // options.tell({index,total,label}): the rule type whose check begins, of those with rules. A type begins once.
    const begun=new Set(),withRules=options.tell?ORDER.filter(active).length:0;
    const begin=t=>{
      if(!active(t))return false;
      if(options.tell&&!begun.has(t)){options.tell({index:begun.size,total:withRules,label:TYPES[t].title});begun.add(t);}
      return true;
    };
    const cap=options.limit??2000,tallies=new Map(),violations=[],notes=[],unassessed=[],stats={candidates:0};
    // What a check asked for could not look at: a note, and data (fullyChecked), so that no reader takes the result for a full one.
    const skip=(type,text,parts=[],reason="")=>{
      const refs=parts.map(p=>p.ref||"?"),note=[text+(refs.length?": "+refs.slice(0,12).join(", ")+(refs.length>12?" and "+(refs.length-12)+" more":""):""),refs.length&&reason?[" (",reason,")"]:"","."];
      notes.push(note);unassessed.push(A.units.record({type,text:note,...(parts.length?{ids:parts.map(p=>p.id)}:null)},"text"));
    };
    // What Waffle's defaults of these kinds govern is not checked (WHILE_DEFAULT): their findings are none.
    const unheld=new Set((selection??[]).some(t=>t.endsWith(WHILE_DEFAULT))?set.list.filter(r=>selection.includes(r.type+WHILE_DEFAULT)&&stockRule(r)).map(r=>r.id):[]);
    if(selection?.length&&mode==="batch"){
      const unowned=ORDER.filter(t=>defaultsLeft(selection,t,()=>set));
      if(selection.some(t=>!t.endsWith(WHILE_DEFAULT)))notes.push("Using the board's batch check selection (Design › Design rules › Check Selection).");
      if(unowned.length)notes.push("Not checked where only Waffle's default rule applies: "+unowned.map(t=>TYPES[t].title).join(", ")+". Add a rule, or turn the whole check on under Design › Design rules › Check Selection.");
    }
    let netIdx=options.netIndex??null,xsAll=null;
    const getXsAll=()=>xsAll??=globalThis.WaffleXSignals?.list?.(scopeDoc,undefined,options.project)||[];
    const hasFilterHit=v=>!netSet||violationNets(v,v.net&&!v.xSignal&&!v.otherId&&!v.subject?.nets?null:(netIdx??=itemNetIndex(scopeDoc)),R,v.xSignal?getXsAll:null).some(n=>netSet.has(n));
    function flag(r,v){
      if(unheld.has(r.id)||netSet&&!hasFilterHit(v))return;
      let t=tallies.get(r.id);if(!t)tallies.set(r.id,t={count:0});
      if(++t.count<=cap)violations.push(A.units.record({type:r.type,ruleId:r.id,ruleName:r.name,source:r.label||r.name,...(set.ruleSets?{ruleSet:ruleSetOf(r)}:null),...v},"detail","title"));
    }
    R.measurementIssues.clear();
    let netDoc=null,pairRow=null;
    const getNetDoc=()=>netDoc??=netSubDocument(doc,defs,netSet,{keepUnassigned:active("unrouted"),netIndex:options.netIndex});
    const pureNetWide=!!netSet&&ORDER.every(t=>!active(t)||NET_SCOPED_SET.has(t));
    const extractDoc=pureNetWide&&!options.geo?getNetDoc():doc;
    // Scope coverage (emptyScopes) reads every extracted list, overlay included: it runs on full runs.
    const coverage=!(options.scopes===false||(options.types||netSet)&&options.scopes!==true);
    const silk=coverage||ORDER.some(t=>active(t)&&readsFeature(t,"silk"));
    const geo=options.geo??extract(extractDoc,defs,{project:options.project,stackKeys:options.stackKeys,...((options.padSlots||active("sameNetClearance"))&&{padSlots:true}),...(!silk&&{silk:false})});
    yield;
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
    // i, j: where a and b stand in the list searched.
    const best=(map,key,v,a,b,i,j)=>{
      const p=map.get(key),swap=!inOrder(a,b),place={d:v.actual,at:v.at,first:swap?j:i,second:swap?i:j,wall:a.wall||b.wall||a.exposed||b.exposed};
      if(!p||rank(place,p.place)<0)map.set(key,{...v,place});
    };
    const flagBest=found=>{for(const {r,place,...v} of found)flag(r,v);};
    const pairKey=(a,b)=>Math.min(a,b)*67108864+Math.max(a,b);
    const pairedClearance=active("clearance")&&needsClearancePairs(R.byType.clearance);
    if(begin("clearance")){
      const CR=R.byType.clearance;
      // The pairs of a list nearer to each other than the rule that holds them asks, by limit(rule, kind, kind), box to box:
      // visit(a, b, i, j, rule, limit). Each box grows by what the rules can ask of its object beyond the least they ask of
      // any, so that one wide rule does not widen the search around every object, and a pair farther apart than the rules ask
      // of either object is not asked for its rule.
      const within=(list,limit,candidate,visit,split)=>{
        const table=R.clearanceTable(list),asks=table.reaches(limit),reach=asks.reduce((a,b)=>Math.min(a,b),Infinity);
        const grown=asks.some(v=>v>reach)?list.map((o,i)=>{const e=asks[i]-reach,b=o.box;return e>0?{box:[b[0]-e,b[1]-e,b[2]+e,b[3]+e]}:o;}):list;
        const beyond=(p,q,d)=>p[0]-q[2]>=d||q[0]-p[2]>=d||p[1]-q[3]>=d||q[1]-p[3]>=d;
        stats.candidates+=pairs(grown,reach,(_,__,i,j)=>{
          const a=list[i],b=list[j];
          if(!candidate(a,b)||beyond(a.box,b.box,Math.max(asks[i],asks[j])))return;
          let r=null;
          if(table.first){
            const first=table.first(i,j);
            if(!first||!options.onRulePair&&beyond(a.box,b.box,limit(first.r,a.ck,b.ck)))return;
            r=table.least(first,i,j);
          }else r=R.clearanceRule(a,b);
          if(!r)return;
          options.onRulePair?.(r,a,b);
          const need=limit(r,a.ck,b.ck);
          if(need>0&&!beyond(a.box,b.box,need))visit(a,b,i,j,r,need);
        },split);
      };
      const F=geo.copper,found=new Map(),holeOf=h=>(h.backdrill?"Back-drill of ":"Hole of ")+h.label;
      // On back-drilled layers the copper of the via's net is gone, so a back-drill is asked as no-net (as polygon pours
      // ask it) and replaces the via's primary hole there.
      const bdByObj=new Map();
      for(const b of geo.bores)if(b.backdrill){let l=bdByObj.get(b.obj);if(!l)bdByObj.set(b.obj,l=[]);l.push(b.span);}
      const inBackdrill=(h,c)=>{const bd=bdByObj.get(h.obj);if(!bd)return false;const lo=Math.max(h.span[0],c.span[0]),hi=Math.min(h.span[1],c.span[1]);return bd.some(([a,b])=>a<=lo&&hi<=b);};
      const boreAs=h=>h.backdrill?{...h,net:"",...(h.asVia&&{asVia:{...h.asVia,net:""}})}:h;
      if(pairedClearance){
        within(F,clearanceGap,(a,b)=>!(a.net===b.net||(netSet&&!netSet.has(a.net)&&!netSet.has(b.net))||a.span[1]<b.span[0]||b.span[1]<a.span[0]||ties&&ties.skip(a,b)),(a,b,i,j,r,need)=>{
          const least=R.least(need),g=pairGap(a,b,least);if(g.d+EPS>=least)return;
          best(found,pairKey(a.obj,b.obj),{r,...A.about(a,b),title:a.label+" ↔ "+b.label,actual:g.d,required:need,limit:"min",at:g.at,otherAt:g.at,subject:subjectNets(a,b),...((r.base??r).objects?{kinds:[a.ck,b.ck]}:null)},a,b,i,j);
        });
        // Hole cells of the matrix: drilled holes against copper of other nets (the hole's
        // own pad or via is skipped), and bores against copper of every net. Only rules that set a hole cell check holes.
        if((geo.holes.length||geo.bores.length)&&CR.some(r=>r.objects&&Object.keys(r.objects).some(k=>k.endsWith("-hole")))){
          within(F.concat(geo.holes,geo.bores.map(boreAs)),(r,a,b)=>(a==="hole")!==(b==="hole")&&clearanceLimit(r,a,b)||0,
            (c,h)=>!(h.obj===c.obj||h.net===c.net&&h.backdrill===undefined||h.span[1]<c.span[0]||c.span[1]<h.span[0]||h.backdrill===undefined&&inBackdrill(h,c)||ties&&h.net&&ties.skip(h,c)),(c,h,i,j,r,need)=>{
            const least=R.least(need),g=pieceGap(h,c,least);if(g.d+EPS>=least)return;
            best(found,pairKey(h.obj,c.obj)+.5,{r,...A.about(h,c,"hole"),title:holeOf(h)+" ↔ "+c.label,what:"Hole clearance",actual:g.d,required:need,limit:"min",at:g.at,otherAt:c.at||g.at,subject:subjectNets(h,c),kinds:["hole",c.ck]},c,h,i,j);
          },F.length);
          // At a wall that no land covers its hole and its copper are one place: the greater of their two gaps is asked of it,
          // once, and the hole's where they are equal.
          for(const [key,v] of [...found])if(v.place.wall&&Number.isInteger(key)){
            const hole=found.get(key+.5);
            if(hole&&Math.abs(v.actual-hole.actual)<=EPS)found.delete(hole.required>=v.required?key:key+.5);
          }
        }
      }
      // Copper across a bore is drilled away: a finding whatever its net, and without a hole cell as well.
      if(geo.bores.length){
        const crossed=new Map();
        stats.candidates+=pairs(geo.bores.concat(F),0,(h,c,i,j)=>{
          const key=pairKey(h.obj,c.obj)+.5;
          if(h.obj===c.obj||h.span[1]<c.span[0]||c.span[1]<h.span[0]||found.has(key))return;
          const g=pieceGap({...h,radius:h.radius-EPS},c,EPS);if(g.d>0)return;
          const b=boreAs(h),r=R.clearanceRule(b,c)||CR[0];
          best(crossed,key,{r,...A.about(h,c,"hole"),title:holeOf(h)+" ↔ "+c.label,what:"Hole clearance",actual:0,required:clearanceGap(r,"hole",c.ck),limit:"min",at:g.at,otherAt:c.at||g.at,subject:subjectNets(b,c),kinds:["hole",c.ck]},h,c,i,j);
        },geo.bores.length);
        for(const [key,v] of crossed)found.set(key,v);
      }
      // In board order, as the certificate store lists them.
      flagBest([...found].sort((x,y)=>x[0]-y[0]).map(x=>x[1]));
      if(CR.some(r=>r.objects&&Object.keys(r.objects).some(k=>/(^|-)poly(-|$)/.test(k))))notes.push("Clearance matrix cells for polygons are kept for Altium round trips; polygon pours use their own clearance.");
      // Keep-outs (pcb-draw.js): copper touching a keep-out on a shared layer (poured copper: drc-pours.js).
      if(globalThis.WafflePCBDraw?.keepoutViolations)for(const v of WafflePCBDraw.keepoutViolations(doc,defs,{limit:Infinity}))flag(R.byType.clearance[0],{...v,limit:"min"});
      // Teardrops left behind by an edit to their track, pad or via.
      if(!options.legacyLabels)for(const t of staleTeardrops(doc,defs)){
        const r=R.clearanceRule({imagined:true,net:t.net,layer:t.layer,span:sideSpan(t.layer)},{imagined:true,net:"",layer:t.layer,span:sideSpan(t.layer)})||R.byType.clearance[0];
        flag(r,{id:t.id,title:"Stale teardrop ("+layerLabel(t.layer)+")"+(t.net?" "+t.net:""),what:"Stale teardrop",detail:"Stale teardrop: "+t.reason+". Add teardrops again (Tools → Teardrops) or delete it.",at:t.at,stale:true});
      }
    }
    yield;
    // Said outright: a board whose objects have no Clearance rule looks clean.
    const loose=!options.legacyLabels&&!netSet&&(!only||only.has("clearance"))?looseObjects(R,geo.copper):null;
    if(loose)notes.push("No Clearance rule holds some "+looseText(loose.kinds)+" apart, for example "+loose.example.map(t=>t.label).join(" and ")+". Their spacing is not checked. Add a Clearance rule for all objects to check it.");
    // The two tracks of a pair that no Clearance rule governs, unless the pair check holds them to the gap.
    const pairNeed=options.legacyLabels?null:pairClearance(R,scopeDoc);
    if(pairNeed&&(!only||only.has("clearance"))){
      const row={id:"pair-clearance",type:"clearance",name:"PairClearance",label:"Clearance between the tracks of a differential pair"},byNet=new Map(),found=new Map(),free=new Map();
      for(const f of geo.copper)if(f.item?.kind==="track"&&!f.parent&&R.pairOfNet.has(f.net)){
        let byLayer=byNet.get(f.net);if(!byLayer)byNet.set(f.net,byLayer=new Map());
        const l=byLayer.get(f.layer);if(l)l.push(f);else byLayer.set(f.layer,[f]);
      }
      for(const p of R.pairs.values()){
        if(netSet&&!netSet.has(p.positive)&&!netSet.has(p.negative))continue;
        for(const [layer,P] of byNet.get(p.positive)||[]){
          const N=byNet.get(p.negative)?.get(layer);if(!N)continue;
          const {gap,rule,judged}=pairNeed.limit(p,layer||"Top"),least=R.least(gap);if(judged&&!off("diffPairsRouting"))continue;
          // Few pieces are too close: only of those is it asked, once for two tracks, whether a Clearance rule governs them.
          stats.candidates+=pairs(P.concat(N),gap,(a,b,i,j)=>{
            if(ties&&ties.skip(a,b))return;
            const g=pairGap(a,b,least);if(g.d+EPS>=least)return;
            const key=pairKey(a.obj,b.obj);if(!free.has(key))free.set(key,pairNeed.free(a,b));
            if(free.get(key))best(found,key,{r:row,...A.about(a,b),title:"Pair "+p.name+" · "+a.label+" ↔ "+b.label,what:PAIR_CLEARANCE,source:rule?rule.name:"Waffle's default clearance",actual:g.d,required:gap,limit:"min",at:g.at,otherAt:g.at},a,b,i,j);
          },P.length);
        }
      }
      flagBest([...found].sort((x,y)=>x[0]-y[0]).map(x=>x[1]));
      pairRow={id:row.id,name:row.name,type:row.type,priority:0,count:tallies.get(row.id)?.count||0,description:"The tracks of a pair stay apart where no Clearance rule applies"};
    }
    const IMP=globalThis.WaffleImpedance;
    const zText=(p,v)=>{const z=IMP?.solve?.({...p.geom,...v});return z?.ok?" · Z "+(v.s!=null?z.zdiff:z.z).toFixed(1)+" Ω (profile "+p.target+" Ω ±"+p.tolerance+" %)":"";};
    if(begin("width"))for(const t of geo.tracks){
      if(netSet&&!netSet.has(t.net))continue;
      const r=options.legacyLabels?R.first("width",t):R.trackWidth(t).width;if(!r||!Number.isFinite(t.width))continue;
      // Rigid-flex: each substack the track runs through has its own profile values.
      const parts=r.impedanceProfile&&globalThis.WaffleRigidFlex?.stacksAlong?.(doc,t.points)||[{stack:null}];
      let profiled=false;
      for(const part of parts){
        const p=profileAt(r,t.item.layer||"Top",doc,R.profiles,part.stack);
        if(!p)continue;profiled=true;
        const low=t.width+EPS<R.least(p.minWidth),high=t.width-EPS>R.most(p.maxWidth);
        if(low||high){flag(r,{id:t.id,title:t.label+(parts.length>1||part.stack&&part.stack!=="main"?" in "+part.regionName:"")+zText(p,{w:t.width}),what:"Impedance width",actual:t.width,required:low?p.minWidth:p.maxWidth,limit:low?"min":"max",at:part.at||t.at,profile:r.impedanceProfile});break;}
      }
      if(profiled)continue;
      const {min,max}=widthAt(r,t.layer);
      if(min!=null&&t.width+EPS<R.least(min))flag(r,{id:t.id,title:t.label,actual:t.width,required:min,limit:"min",at:t.at});
      else if(max!=null&&t.width-EPS>R.most(max))flag(r,{id:t.id,title:t.label,actual:t.width,required:max,limit:"max",at:t.at});
    }
    if(begin("routingLayers"))for(const t of geo.tracks){
      if(netSet&&!netSet.has(t.net))continue;
      const r=R.first("routingLayers",t);
      if(r&&r.excluded.includes(t.item.layer||"Top"))flag(r,{id:t.id,title:t.label,detail:"Layer "+layerLabel(t.item.layer||"Top")+" is not allowed for routing",at:t.at});
    }
    if(begin("viaStyle"))for(const v of geo.vias){
      if(netSet&&!netSet.has(v.net))continue;
      const {land,hole}=R.viaStyle(v),i=v.item;
      const test=(r,actual,min,max,what,field)=>{
        if(!r||!Number.isFinite(actual))return;
        if(min!=null&&actual+EPS<R.least(min))flag(r,{id:v.id,title:v.label,what,field,actual,required:min,limit:"min",at:v.at});
        else if(max!=null&&actual-EPS>R.most(max))flag(r,{id:v.id,title:v.label,what,field,actual,required:max,limit:"max",at:v.at});
      };
      test(hole,i.drill,hole?.holeMin,hole?.holeMax,"Via hole","hole");
      test(land,i.diameter,land?.diameterMin,land?.diameterMax,"Via diameter","diameter");
    }
    if(begin("holeSize"))for(const h of geo.holes){
      const r=R.first("holeSize",h);if(!r)continue;const d=h.radius*2;
      if(r.min!=null&&d+EPS<R.least(r.min))flag(r,{...A.about(h),title:h.label,what:"Hole",actual:d,required:r.min,limit:"min",at:h.at,subject:subjectNets(h)});
      else if(r.max!=null&&d-EPS>R.most(r.max))flag(r,{...A.about(h),title:h.label,what:"Hole",actual:d,required:r.max,limit:"max",at:h.at,subject:subjectNets(h)});
    }
    if(begin("annularRing"))for(const h of geo.holes){
      if(h.ring==null)continue;const r=R.first("annularRing",h);
      if(r&&h.ring+EPS<R.least(r.min)){
        const actual=Math.max(0,h.ring),subject={ring:actual,...subjectNets(h)};
        if(h.padIndex!=null)Object.assign(subject,{padIndex:h.padIndex},A.footprintPadKeys(h.parent.def,h.item,h.padIndex,h.padCount));
        flag(r,{id:h.id,title:h.label,what:"Annular ring",actual,required:r.min,limit:"min",at:h.at,subject});
      }
    }
    if(begin("holeToHole")){
      const reach=Math.max(...R.byType.holeToHole.map(r=>r.gap)),found=new Map(),stack=globalThis.WaffleViaStack;
      let keys;const micro=h=>h.kind==="via"&&(stack?stack.isMicrovia(h.item,keys??=stack.keysOf(doc,null,defs)):h.item.microvia===true);
      stats.candidates+=pairs(geo.holes,reach,(a,b,i,j)=>{
        if(a.span[1]<b.span[0]||b.span[1]<a.span[0])return;
        const r=R.either("holeToHole",a,b);if(!r)return;
        const touches=a.span[1]===b.span[0]||b.span[1]===a.span[0];
        if(touches&&dist(a.at,b.at)<=EPS){
          if(r.allowStackedMicrovias===false&&micro(a)&&micro(b))
            flag(r,{id:a.id,otherId:b.id,title:a.label+" ↔ "+b.label,detail:"Stacked microvias are disallowed",at:a.at,subject:subjectNets(a,b)});
          return;
        }
        const least=R.least(r.gap),{d,at}=pairGap(a,b,least);if(d+EPS>=least)return;
        best(found,pairKey(a.obj,b.obj),{r,...A.about(a,b),title:a.what+" hole "+a.label+" ↔ "+b.what+" hole "+b.label,actual:d,required:r.gap,limit:"min",at,otherAt:b.at,subject:subjectNets(a,b)},a,b,i,j);
      });
      flagBest(found.values());
    }
    if(begin("fabricationTestpoint")){
      for(const o of geo.testpoints){
        const i=o.item;
        for(const side of ["Top","Bottom"]){
          if(i.fabTestpoint!==side&&i.fabTestpoint!=="Both"||o.here?.includes(side)===false)continue;
          const idx=copperIndex(side),r=R.first("fabricationTestpoint",{...o,layer:side,span:[idx,idx]});if(!r)continue;
          const location={...A.about(o),title:o.label+" · "+side+" fabrication testpoint",at:o.at};
          if(!r[side==="Top"?"allowTop":"allowBottom"])flag(r,{...location,detail:"Fabrication testpoint side is disallowed"});
          const land=i.kind==="via"?globalThis.WaffleViaStack?.padOn(i,side)??{diameter:i.diameter,shape:i.shape||"round"}:null;
          const size=land?(land.shape==="round"?land.diameter:null):i.shape==="round"&&Math.abs(i.w-i.h)<EPS?i.w:null;
          for(const [what,actual,min,max] of [["Land diameter",size,r.minSize,r.maxSize],["Drill",i.drill||0,r.minHole,r.maxHole]]){
            if(!Number.isFinite(actual))continue;
            if(actual+EPS<R.least(min))flag(r,{...location,what,actual,required:min,limit:"min"});
            else if(max!=null&&actual-EPS>R.most(max))flag(r,{...location,what,actual,required:max,limit:"max"});
          }
        }
      }
    }
    if(begin("componentHeight")){const PB=globalThis.WaffleSTEP&&WafflePartBody,ruleOf=part=>R.first("componentHeight",{id:part.id,item:part,kind:"part",component:part.ref,at:[part.x,part.y],layer:part.layer||"Top",box:[part.x,part.y,part.x,part.y]});
      if(PB)PB.drc(doc,defs,{ruleOf,least:R.least,most:R.most,flag,skip:(...a)=>skip("componentHeight",...a),project:options.project,live:mode==="online"});else skip("componentHeight","Height checks need the 3D geometry module");}
    let copperReport;
    yield;
    if(begin("modifiedPolygon")&&doc.items.some(i=>i.kind==="polygon"&&!i.cutout)){
      const P=globalThis.WafflePolygonPour;
      if(!P)skip("modifiedPolygon","Modified Polygon checks need the polygon pour module");
      else{
        copperReport=P.inspectCopper(scopeDoc,defs,{project:options.project,...(copperRules?{rules:copperRules}:null)});
        if(copperReport.state==="pending"||copperReport.state==="unknown"){
          stats.copperPending=copperReport.state;
          notes.push("Modified Polygon checks are waiting for copper verification.");
        }
        const changed=new Set(copperReport.stale);
        for(const i of doc.items)if(i.kind==="polygon"&&!i.cutout&&i.points?.length){
          const r=R.first("modifiedPolygon",{id:i.id,item:i,kind:"polygon",polygon:i.name||"",net:i.net||"",layer:i.layer,at:i.points[0],box:A.bounds(i.points)});
          if(r&&(i.shelved?!r.allowShelved:changed.has(i.id)&&!r.allowModified))flag(r,{id:i.id,title:i.name||"Polygon",detail:i.shelved?"Polygon is shelved":"Polygon needs to be repoured",at:i.points[0]});
        }
      }
    }
    if(begin("boardOutlineClearance"))edgeCheck(doc,geo,outlineInk?legend:null,R,flag,notes,stats);
    if(begin("silkToMask")&&geo.silk.length&&geo.pads.length){
      const openings=[],regions=WaffleLayers.regionsOf(doc),growth=coverlayGrowth(R);
      for(const p of geo.pads){
        for(const [side,coverlay] of maskSides(p,regions,true)){
          const layer=side===0?"Top":"Bottom",mask=R.first("solderMask",{...p,layer,span:[side,side]}),top=side===0;
          const tent=p.item.tent?.[top?"top":"bottom"]??(Number.isFinite(p.item.maskExpansion)?false:mask?.[top?"tentTop":"tentBottom"]);
          const expansion=coverlay?growth:p.item.maskExpansion??mask?.expansion??DEFAULT_SOLDER;
          if(tent)continue;
          // Placed as the land itself and the fabricated mask are (WaffleMaskOpenings): a mirrored part's pad is mirrored.
          const placed=p.maskOnly?null:WaffleResolvedLand.place(p.item,p.parent);
          const shape=p.maskOnly?(p.radius+expansion>0?{core:[p.at],radius:p.radius+expansion}:null):padCore(p.item,placed.at,placed.angle,expansion,placed.mirror);
          if(!shape)continue;
          const aperture=openingFeature(p,shape,!p.maskOnly&&WaffleResolvedLand.shape(p.item.shape,p.item.w,p.item.h)==="custom");
          if(!aperture)continue;
          const box=p.box.map((v,k)=>k<2?Math.min(v,aperture.box[k]):Math.max(v,aperture.box[k]));
          openings.push({...aperture,box,land:p,coverlay,expansion,exposed:p.maskOnly?null:expansion<0?aperture:p,side});
        }
      }
      const reach=Math.max(...R.byType.silkToMask.map(r=>r.gap))+Math.max(0,...openings.map(o=>o.expansion)),found=new Map();
      stats.candidates+=pairs(geo.silk.concat(openings),reach,(s,p,i,j)=>{
        if(p.side!==s.side)return;
        const r=R.either("silkToMask",p,s);if(!r)return;
        // Existing native rules keep their documented outline-offset measurement and marker.
        const legacy=r.exposedCopper==null,surface=legacy?p.land:r.exposedCopper?p.exposed:p;
        if(!surface||legacy&&p.land.maskOnly)return;
        const least=R.least(r.gap),g=pieceGap(s,surface,least+(legacy?p.expansion:0)),d=legacy?Math.max(0,g.d-p.expansion):g.d;if(d+EPS>=least)return;
        best(found,pairKey(s.obj,p.obj),{r,...A.about(s,p),title:s.label+" ↔ "+(r.exposedCopper?"exposed copper of ":p.coverlay?"coverlay opening of ":"mask opening of ")+p.label,actual:d,required:r.gap,limit:"min",at:g.at,otherAt:p.at},s,p,i,j);
      },geo.silk.length);
      flagBest(found.values());
    }
    if(begin("silkToMask")){
      if(!outlineInk&&legend.unavailable)notes.push(legend.unavailable+(legend.unavailable===1?" overlay text object":" overlay text objects")+" had missing or substituted glyph geometry.");
      // The earlier mask pass owns linework even when outline clearance needs all overlay ink.
      const text=outlineInk?legend.features.filter(f=>f.kind==="text"):legend.features;
      stats.candidates+=legendMaskCheck(doc,defs,R,text,flag,notes,skip);
    }
    if(begin("silkToSilk")&&geo.silk.length){
      const reach=Math.max(...R.byType.silkToSilk.map(r=>r.gap)),found=new Map(),owners=new Map();
      const owner=Uint32Array.from(geo.silk,f=>owners.get(f.group)??owners.set(f.group,owners.size).get(f.group));
      stats.candidates+=pairs(geo.silk,reach,(a,b,i,j)=>{
        if(a.side!==b.side||a.free&&b.free)return;
        const r=R.either("silkToSilk",a,b);if(!r)return;
        const least=R.least(r.gap),g=pairGap(a,b,least);if(g.d+EPS>=least)return;
        best(found,pairKey(a.obj,b.obj),{r,...A.about(a,b),title:a.label+" ↔ "+b.label,actual:g.d,required:r.gap,limit:"min",at:g.at,otherAt:g.at},a,b,i,j);
      },null,owner);
      flagBest(found.values());
    }
    if(begin("short")||begin("unrouted")){
      let conn=null;
      const connDoc=netSet&&active("unrouted")&&!active("short")?getNetDoc():doc;
      // Without the un-routed check only shorts are read: no airwires (connectivity.js).
      try{conn=typeof options.connections==="function"?options.connections():options.connections||globalThis.WaffleConnectivity?.inspect(connDoc,defs,undefined,{airwires:active("unrouted"),project:options.project,...(copperRules?{rules:copperRules}:null),...(scopeDoc!==connDoc?{scopeDoc}:null)})||null;}
      catch(e){notes.push("Connectivity was unavailable: "+e.message);}
      if(!conn)skip("short","Short-circuit and un-routed net checks need the board connectivity module");
      else{
        if(active("short"))shortFlags(R,conn,flag);
        for(const t of conn.ties||[])notes.push("Net tie "+(t.ref||t.id)+" joins "+t.nets.join(" and ")+" (allowed short).");
        if(active("unrouted"))unroutedFlags(R,conn,flag,netSet);
      }
    }
    yield;
    // Return path vias (via-fence.js): layer-changing signal vias need a reference via nearby.
    if(begin("returnPathVia")){
      const F=globalThis.WaffleViaFence;
      if(!F)skip("returnPathVia","Return path via checks need the via fencing module");
      else{const fullDoc=options.scopeDoc||doc,nets=F.boardNets(fullDoc,defs);
        // A rule's references: the board's nets in its second scope (All: the ground nets).
        const refs=new Map(R.byType.returnPathVia.map(r=>[r,nets.filter(n=>allScope(r.scope2)?F.isGround(n):r.m2(netSubject(n)))]));
        const ruleOf=new Map(),governs=(r,via)=>{
          if(!ruleOf.has(via.id))ruleOf.set(via.id,R.directed("returnPathVia",copperSubject(via,null,"via",[via.x,via.y]),x=>refs.get(x).length>0));
          return ruleOf.get(via.id)===r;};
        for(const [r,referenceNets] of refs)if(referenceNets.length)
          for(const v of F.returnPathCheck(doc,defs,{signal:(_net,via)=>governs(r,via),referenceNets,distance:r.distance,most:R.most,boardNetsDoc:fullDoc}))flag(r,v);
      }
    }
    if(begin("layerPairs")||begin("hdiVias")){const VS=globalThis.WaffleViaStack;if(VS?.hdi)VS.hdi.drc(doc,defs,{first:(t,o)=>R.first(t,o),least:R.least,flag,notes,active});else skip("layerPairs","Layer pair and HDI via checks need the via stack module");}/* hdi-drc */
    if(begin("viaStub")){const VS=globalThis.WaffleViaStubs;if(VS)VS.drc(doc,defs,{first:(t,o)=>R.first(t,o),most:R.most,flag,notes,project:options.project});else skip("viaStub","Via stub checks need the via stub module");}
    if(begin("zClearance")){const Z=globalThis.WaffleZClearance;if(Z)stats.candidates+=Z.drc(doc,defs,{geo,board:scopeDoc,rules:R.byType.zClearance,first:(t,o)=>R.first(t,o),least:R.least,pairs,pieceGap,flag,notes,candidate:options.onRulePair})||0;else skip("zClearance","Z-axis clearance checks need the Z-axis module");}
    if(begin("sameNetClearance")){const SN=globalThis.WaffleSameNetClearance;if(SN)stats.candidates+=SN.drc(doc,defs,{geo,R,flag})||0;else skip("sameNetClearance","Same-net clearance checks need the same-net clearance module");}
    if(MORE_RULE_TYPES.some(active)){const MR=globalThis.WaffleMoreRules;if(MR){const mrDoc=netSet?getNetDoc():doc,mrGeo=netSet&&!pureNetWide?{...geo,pads:geo.pads.filter(p=>p.net&&netSet.has(p.net)),tracks:geo.tracks.filter(t=>t.net&&netSet.has(t.net)),vias:geo.vias.filter(v=>v.net&&netSet.has(v.net))}:geo;stats.candidates+=MR.drc(mrDoc,defs,{geo:mrGeo,R,active,flag,notes,scopeDoc:netSet?mrDoc:scopeDoc})||0;}else skip(MORE_RULE_TYPES.find(active),"Additional manufacturing and SMT checks need the manufacturing checks module");}
    if(begin("currentCapacity")){const CC=globalThis.WaffleIPC2152;if(CC)stats.candidates+=CC.drc(doc,defs,{rules:R.byType.currentCapacity,first:(t,o)=>R.first(t,o),flag,notes,geo,set,project:options.project,journal:options.journal})||0;else skip("currentCapacity","Current capacity checks need the IPC-2152 module");}
    if(begin("creepage")){const K=globalThis.WaffleCreepage;if(K)stats.candidates+=K.drc(doc,defs,{geo,R,flag,notes,project:options.project})||0;else skip("creepage","Creepage checks need the creepage module");}
    if(begin("dfaSpacing")){const D=globalThis.WaffleDFA;if(D)D.drc(doc,defs,{rules:R.byType.dfaSpacing,least:R.least,flag,notes,stats});else skip("dfaSpacing","DFA spacing checks need the DFA module");}
    // Component clearance, and the enclosure round the board with or without a rule (collision-3d.js).
    const boxed=!netSet&&mode!=="online"&&(!options.scopeDoc||options.scopeDoc===doc)&&(!only||only.has("componentClearance"))&&(doc.mcad?.enclosure||options.enclosure||globalThis.WaffleMCADStep?.current?.(doc)),C3=globalThis.WaffleCollision3D;
    const clears=begin("componentClearance"),enclosureRow=!clears&&!boxed?null:C3?C3.drc(doc,defs,{rules:clears?R.byType.componentClearance:[],least:R.least,flag,tallies,notes,stats,skip:(...a)=>skip("componentClearance",...a),project:options.project,enclosure:options.enclosure,enclosureGap:options.enclosureGap,foldProgress:options.foldProgress,kept:options.bodies}):
      skip("componentClearance","Component clearance checks need the 3D collision module");
    if(begin("diffPairsRouting")&&R.pairs.size)diffPairCheck(geo,R,flag,doc,zText,netSet,off("clearance")?null:pairNeed);
    if(begin("width")||begin("diffPairsRouting")){const IC=globalThis.WaffleImpedanceChecks;if(IC)IC.drc(doc,defs,{geo,R,flag,notes,sideSpan,project:options.project,boardNetsDoc:options.scopeDoc||doc});else {const type=["width","diffPairsRouting"].find(t=>R.byType[t].some(r=>r.impedanceProfile));if(type)skip(type,"Impedance profile checks need the impedance check module");}}/* impedance checks: window, neck-down, reference (impedance-checks.js) */
    yield;
    // Rigid-flex: regions, bends, stiffeners (rigid-flex.js).
    const flexFrom=notes.length,flexModel=boardRegions(scopeDoc,defs,notes);
    if(flexModel?.unreadable)notes.push(flexModel.unreadable+" The board was checked with a stack derived from its objects.");
    if(flexModel?.unplaced.length)notes.push("Checked with the main stack, because the substack they name is not on the board: board region"+(flexModel.unplaced.length===1?" ":"s ")+flexModel.unplaced.join(", ")+".");
    const flexBoard=!!flexModel?.flexBoard,flexTitles=types=>types.filter(active).map(t=>TYPES[t].title).join(", ");
    if(flexModel&&[...RIGID_FLEX].some(active)){
      const loose=flexBoard?[]:WaffleRigidFlex.unmarkedFlex(scopeDoc,defs),bendRules=flexTitles(["bendKeepout","bendCrossing","bendRadius"]);
      if(loose.length)notes.push("Rigid-flex rules were not evaluated: the layer stack has flex materials ("+loose.join(", ")+") but no part of it is marked as flex. Turn on Flex for the stack in the Layer stack manager. Not evaluated: "+flexTitles([...RIGID_FLEX])+".");
      else if(flexBoard&&bendRules){if(flexModel.flex&&!flexModel.bends.length)notes.push("The board has flex but no bend lines, so these rules had no bend to check: "+bendRules+". Draw the bend lines in Board planning.");}
    }
    const paths=flexBoard&&(active("bendCrossing")||active("flexRouting"))?WaffleRigidFlex.copperPaths(geo):null;
    if(flexBoard&&[...RIGID_FLEX].some(active))WaffleRigidFlex.check(doc,defs,{model:flexModel,geo,paths,active:t=>active(t)&&RIGID_FLEX.has(t),first:(t,o)=>R.first(t,o),least:R.least,flag,notes});
    if(flexBoard&&(begin("flexLayers")||begin("flexRouting")||begin("flexBuild"))){const FD=globalThis.WaffleFlexDRC;if(FD)FD.drc(doc,defs,{model:flexModel,geo,paths,active,first:(t,o)=>R.first(t,o),least:R.least,most:R.most,flag,pairs,stackNets:options.stackNets,coverlayLeft:options.coverlayLeft});else skip(["flexLayers","flexRouting","flexBuild"].find(active),"Checks of holes in flex, flex routing and construction need the flex DRC module");}
    const flexNotes=notes.slice(flexFrom); A.units.record(flexNotes,...flexNotes.keys());
    // Starved thermals: obstacles that cut relief spokes below the rule minimum.
    if(begin("polygonConnect")&&R.byType.polygonConnect.some(r=>r.minEntries>0)&&WaffleCopper.regions(doc).some(r=>r.polygon!=null)){
      const P=globalThis.WafflePolygonPour;
      if(!P)skip("polygonConnect","Polygon connect checks need the polygon pour module");
      else{
        // A caller's intervening callbacks can change the board or project.
        const canReuse=copperReport&&typeof options.connections!=="function"&&!options.onRulePair;
        const checked=canReuse?copperReport:P.inspectCopper(scopeDoc,defs,{project:options.project,...(copperRules?{rules:copperRules}:null)});
        if(checked.state==="stale")notes.push("Polygon pours are out of date. Repour them to check thermal relief connections.");
        else if(checked.state!=="current"){stats.copperPending=checked.state;notes.push("Thermal relief checks are waiting for copper verification.");}
        if(checked.state==="current"||checked.state==="stale"){
          // Polygon by polygon, each with the objects that can be its targets (thermalTargets): a pass costs
          // the polygons' nets, not the polygons times every object. options.thermalPolygons (ids): only
          // these; options.thermalsBy (a Map): each checked polygon's findings.
          const regions=new Map(),only=options.thermalPolygons,memo=P.padMemo();let cx=null;
          for(const g of WaffleCopper.currentRegions(checked))if(g.polygon!=null)(regions.get(g.polygon)||regions.set(g.polygon,[]).get(g.polygon)).push(g);
          if(regions.size){
            const targets=thermalTargets(doc,defs,doc===scopeDoc?(netIdx??=itemNetIndex(scopeDoc)):itemNetIndex(doc));
            // (in pour order, as thermals() walks the board's polygons)
            const order=doc.items.filter(i=>i.kind==="polygon"&&regions.has(i.id)&&(!only||only.has(i.id))).map(i=>[P.settings(i).pourIndex,i]).sort((a,b)=>a[0]-b[0]);
            for(const [,polygon] of order){
              cx??=P.connectContext(doc,defs,{project:options.project,compiled});
              if(cx.unknown){notes.push("Thermal relief connections were not checked: "+cx.unknown.message);break;}
              const start=violations.length,view={...doc,items:[polygon,...targets(P.settings(polygon).net)],pcbDrawing:{...doc.pcbDrawing,pours:regions.get(polygon.id)}};
              for(const t of P.thermals(view,defs,{project:options.project,compiled,memo,connect:cx})){
                const r=R.first("polygonConnect",{net:t.net,layer:t.layer,span:sideSpan(t.layer),component:t.component});if(!r)continue;
                if(t.connected<r.minEntries)flag(r,{...A.about({id:t.id,parent:t.parent,item:t.pad}),title:t.label+" ("+layerLabel(t.layer)+") "+t.net,
                  detail:"Starved thermal: "+t.connected+" of "+t.entries+(t.entries===1?" relief spoke":" relief spokes")+" connected, minimum "+r.minEntries,at:t.at,connected:t.connected,entries:t.entries,required:r.minEntries,subject:subjectNets(t)});
              }
              options.thermalsBy?.set(polygon.id,violations.slice(start));
            }
          }
        }
        if(options.thermalsBy){options.thermalsBy.state=checked.state;options.thermalsBy.owners=checked.owners;}
      }
    }
    yield;
    // All matched paths in this pass use the same per-net copper and pad graphs.
    const xsActive=Object.entries(xsBy).some(([type,rules])=>(!only||only.has(type))&&rules.length);
    const L=globalThis.WaffleLength;
    const timing=xsActive||active("matchedLengths")||active("delay")||active("matchedDelays")||active("relativeDelay");
    const routingIndex=timing&&L ? L.routingIndex(doc,defs,{project:options.project}) : undefined;
    if(begin("length")||begin("matchedLengths")){
      const lengths=globalThis.WaffleLength?.netLengths?netLengths(doc,defs,{viaHeights:options.viaHeights,...(netSet?{nets:netSet}:null)}):null;
      if(!lengths)skip("length","Length checks need the length module");
      else if(!boardThickness(doc))notes.push(["Board thickness is unknown, so via heights use a ",1.6," board."]);
      if(lengths&&active("length"))for(const e of lengths.values()){
        const r=R.first("length",{...netSubject(e.net),length:e.length});if(!r)continue;
        if(e.length+EPS<R.least(r.min))flag(r,{id:e.id,net:e.net,title:"Net "+e.net,what:"Length",actual:e.length,required:r.min,limit:"min",at:e.first});
        else if(r.max!=null&&e.length-EPS>R.most(r.max))flag(r,{id:e.id,net:e.net,title:"Net "+e.net,what:"Length",actual:e.length,required:r.max,limit:"max",at:e.first});
      }
      if(lengths&&active("matchedLengths"))for(const g of matchedGroups(doc,{compiled:R,nets:lengths.keys()})){
        // hs-series: a net through a series part (or in a stored xSignal) is matched source pin → part → load pin (WaffleLength.matchLength).
        const ML=globalThis.WaffleLength?.matchLength,xl=new Map(),mx=n=>{if(!ML)return null;if(!xl.has(n)){let x=null;try{x=ML(doc,defs,n,{routingIndex,project:options.project});}catch{x=null;}xl.set(n,x&&x.xSignal&&!x.unrouted?x:null);}return xl.get(n);};
        const r=R.byType.matchedLengths.find(x=>x.id===g.ruleId),len=n=>(mx(n)?.length??lengths.get(n)?.length)||0,seenXs=new Set();
        const target=Math.max(...g.nets.map(len));
        for(const n of g.nets){const e=lengths.get(n),xs=mx(n);if(xs){if(seenXs.has(xs.xSignal))continue;seenXs.add(xs.xSignal);}if(target-len(n)>R.most(r.tolerance)+EPS)
          flag(r,{id:e?.id,net:n,title:["Net "+n+" against longest ",target],what:"Length",actual:len(n),required:target-r.tolerance,target,limit:"min",at:e?.first});}
        if(r.withinPair)for(const p of g.pairs){const skew=Math.abs(len(p.positive)-len(p.negative));
          if(skew>R.most(r.pairTolerance)+EPS){const e=lengths.get(p.positive)||lengths.get(p.negative);
            flag(r,{id:e?.id,title:"Differential pair "+p.name+" ("+p.positive+" / "+p.negative+")",what:"Intra-pair skew",actual:skew,required:r.pairTolerance,limit:"max",at:e?.first,subject:{nets:[p.positive,p.negative].filter(Boolean)}});}}
      }
    }
    // Propagation Delay, Matched Delays and Relative Delay (timing-vision.js): delays from the layer stack.
    if(begin("delay")||begin("matchedDelays")||begin("relativeDelay")){const T=globalThis.WaffleTiming;if(T)T.drc(doc,defs,{R,active,flag,notes,routingIndex,project:options.project,filterNets:netSet});else skip("delay","Delay checks need the timing module");}
    if(xsActive){const X=globalThis.WaffleXSignals;if(X)X.drc(doc,defs,{routingIndex,project:options.project,R:{...R,byType:{...R.byType,...xsBy}},active:t=>(!only||only.has(t))&&xsBy[t]?.length>0,flag,notes,filterNets:netSet});else skip("length","xSignal rules need the xSignals module");}
    // hs-rules: routing topology (topology.js), parallel segments (parallel-segment.js), return path (return-path.js).
    if((!only||only.has("routingTopology"))&&R.byType.routingTopology.some(r=>TOPO_CHECKED.has(r.topology))){const T=globalThis.WaffleTopology;if(T)T.drc(doc,defs,{R,flag,notes,project:options.project});else skip("routingTopology","Routing topology checks need the topology module");}
    if(begin("parallelSegment")){const P=globalThis.WaffleParallelSegment;if(P)stats.candidates+=P.drc(doc,defs,{R,rules:R.byType.parallelSegment,flag,notes,scopeDoc})||0;else skip("parallelSegment","Parallel segment checks need the parallel segment module");}
    if(begin("returnPath")){const RP=globalThis.WaffleReturnPath;if(RP)RP.drc(doc,defs,{R,rules:R.byType.returnPath,most:R.most,flag,notes,project:options.project,boardNetsDoc:options.scopeDoc||doc});else skip("returnPath","Return path checks need the return path module");}
    if(geo.unassigned&&active("clearance"))notes.push(geo.unassigned+(geo.unassigned===1?" copper object without a net was ":" copper objects without a net were ")+(pairedClearance?"checked for clearance against copper of a net"+(geo.unassigned===1?".":", not against each other."):"not checked for clearance."));
    if(geo.excluded){
      const text=geo.excluded+(geo.excluded===1?" copper object with an unsupported shape was":" copper objects with unsupported shapes were")+" not checked.";
      notes.push(text);
      // Data for the checks asked for that measure all copper: no other one misses these objects.
      for(const type of COPPER_GAPS)if(active(type))unassessed.push({type,text:TYPES[type].title+": "+text});
    }
    const diagnostics=R.diagnostics.concat([...R.measurementIssues.values()]).filter(d=>!only||only.has(d.type));
    for(const d of diagnostics)flag(set.list.find(r=>r.id===d.ruleId),{id:d.objectId,what:"Rule scope",title:d.message,detail:d.message,scopeDiagnostic:d});
    const summary=set.list.filter(r=>ruleActive(set,r)&&(tallies.has(r.id)||CHECKED.has(r.type)||r.type==="routingTopology"&&TOPO_CHECKED.has(r.topology)/* hs-topology */)&&!unheld.has(r.id)&&(!only||only.has(r.type))&&(flexBoard||!RIGID_FLEX.has(r.type))).map(r=>({id:r.id,name:r.name,type:r.type,priority:r.priority,count:tallies.get(r.id)?.count||0,description:describe(r,"mm"),...(set.ruleSets?{ruleSet:ruleSetOf(r)}:null)}));
    if(!netSet&&checkSelected(scopeDoc,"roomDefinition",options)){
      if(globalThis.WaffleRooms){const room=WaffleRooms.drc(doc,defs,flag,tallies);if(room)summary.push(room);}
      else if(doc.rooms?.length)skip("roomDefinition","Room definition checks need the rooms module");
    }
    if(!netSet&&checkSelected(scopeDoc,"componentArea",options)){
      if(C3){if(C3.hasAreas(doc))summary.push(C3.areaDrc(doc,defs,{flag,tallies,skip:(...a)=>skip("componentArea",...a),project:options.project}));}
      else if(hasComponentAreas(doc))skip("componentArea","Component keep-out checks need the 3D collision module");
    }
    if(enclosureRow)summary.push(enclosureRow);
    if(pairRow)summary.push(pairRow);
    const total=summary.reduce((n,r)=>n+r.count,0);
    A.units.record(notes,...notes.keys());
    return {violations,rules:summary,total,complete:!diagnostics.length,diagnostics,unassessed,unassigned:geo.unassigned,excluded:geo.excluded,notes,flexNotes,emptyScopes:empty,
      ...(netSet?{checkedNets:[...netSet]}:null),
      stats:{...stats,objects:geo.objects,copper:geo.copper.length,silk:geo.silk.length,holes:geo.holes.length,ms:Math.round(now()-started)}};
  }
  // The board's edge as Board Outline Clearance reads it: the outline and cutouts (rings), a feature for each of
  // their sides, how far these can lie from an edge with arcs (slack), and how a finding says that a point is off the
  // board ("": it is on it). null without an outline.
  function boardEdges(doc){
    const ol=Array.isArray(doc.outline)&&doc.outline.length>=3?doc.outline:null;if(!ol)return null;
    let holes=[];try{holes=(globalThis.WaffleBoardShape?.holes?.(doc)||[]).filter(h=>h.length>=3);}catch{holes=[];}
    const rings=[ol,...holes],base={obj:-1,id:null,net:"",span:[0,127]},S=globalThis.WaffleBoardShape,shape=S?.fresh(doc);
    return {rings,slack:shape&&[shape.contour,...(shape.cutouts||[])].flat().some(s=>s.kind==="arc")?S.TOL:0,features:rings.flatMap((ring,k)=>ring.map((pt,n)=>feature({...base,label:k?"Board cutout":"Board edge"},[pt,ring[(n+1)%ring.length]],0))),
      off:at=>holes.some(h=>inRing(at,h))?" inside a board cutout":inRing(at,ol)?"":" outside the board outline"};
  }
  // The board's regions, bends and stiffeners for the rigid-flex rules (rigid-flex.js), or null: a board without a
  // stored layer stack has none. Ask with the whole board, which keeps them from check to check.
  function boardRegions(doc,defs,notes){
    if(doc.stackup==null)return null;
    try{return globalThis.WaffleRigidFlex?.regionsResolved(doc,defs)??null;}catch(e){notes?.push("Rigid-flex checks skipped: "+e.message);return null;}
  }
  // Board Outline Clearance: copper and opted-in overlay ink against the outer
  // outline and cutouts. Ink entirely outside the board is also a violation.
  function edgeCheck(doc,geo,legend,R,flag,notes,stats){
    const edges=boardEdges(doc);
    if(!edges){notes.push("Board outline clearance needs a board outline.");return;}
    const E=edges.features;
    const C=geo.copper;
    const reach=Math.max(...R.byType.boardOutlineClearance.map(r=>r.gap)),found=new Map(),off=new Map();
    for(const c of C){
      // (Once an object, but for a land beside its hole, and a wall no land covers: each may be off the board alone.)
      if(off.get(c.obj)||off.has(c.obj)&&!c.exposed&&!c.wall)continue;const at=c.at||c.core[0],out=edges.off(at);off.set(c.obj,out);
      const r=out&&R.first("boardOutlineClearance",c);
      if(r?.gap>0)found.set(c.obj,{r,...A.about(c),title:c.label+out,what:"Board edge",actual:0,required:r.gap,limit:"min",at,subject:subjectNets(c)});
    }
    stats.candidates+=pairs(C.concat(E),reach,(c,e)=>{
      if(off.get(c.obj))return;
      const r=R.first("boardOutlineClearance",c);if(!r)return;
      const least=R.least(r.gap),g=pieceGap(c,e,least);if(g.d+EPS>=least)return;
      const p=found.get(c.obj);if(!p||g.d<p.actual)found.set(c.obj,{r,...A.about(c),title:c.label+" ↔ "+e.label,what:"Board edge",actual:g.d,required:r.gap,limit:"min",at:g.at,subject:subjectNets(c)});
    },C.length);
    for(const {r,...v} of found.values())flag(r,v);
    if(!legend)return;
    if(legend.unavailable)notes.push(legend.unavailable+(legend.unavailable===1?" overlay object has":" overlay objects have")+" unavailable or substituted artwork for board outline clearance.");
    const S=globalThis.WaffleBoardShape,shape=S?.fresh(doc);
    const rings=shape?[shape.contour,...(shape.cutouts||[])].map(c=>S.flattenContour(c,EPS)):edges.rings;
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
      else ink.push({...f,rule,base,least:R.least(rule.gap)});
    }
    const worst=new Map();
    stats.candidates+=pairs(ink.concat(boundaries),Math.max(...rules.map(r=>r.gap)),(f,e)=>{
      const prior=worst.get(f.obj),g=pieceGap(f,e,Math.min(prior?.actual??Infinity,f.least));
      if(g.d+EPS>=f.least||prior&&g.d>=prior.actual)return;
      worst.set(f.obj,{...f.base,title:f.label+" ↔ "+e.label,actual:g.d,at:g.at,rule:f.rule});
    },ink.length);
    for(const {rule,...v} of worst.values())flag(rule,v);
  }
  function diffPairUncoupled(p,sides,ruleAt,R){
    let worst=null;
    for(const [own,mateLayers] of sides){
      let uncoupled=0,at=null,id=null,rule=null;
      const spatialByLayer=new Map();
      for(const s of own){
        const m=ruleAt(s.layer,s.stack);if(!m||m.c.maxUncoupled==null)continue;rule=m;
        const len=dist(s.a,s.b),steps=Math.max(1,Math.min(200,Math.ceil(len/.1)));
        const mates=mateLayers.get(s.layer);
        const reach=s.w/2+m.most+2*EPS;
        let nearMates=mates,sp=null;
        if(mates&&mates.length>16&&Number.isFinite(reach)){
          sp=spatialByLayer.get(s.layer);
          if(!sp)spatialByLayer.set(s.layer,sp=globalThis.WaffleSpatial.create(mates,o=>o.box,2));
          nearMates=sp.query([Math.min(s.a[0],s.b[0])-reach,Math.min(s.a[1],s.b[1])-reach,Math.max(s.a[0],s.b[0])+reach,Math.max(s.a[1],s.b[1])+reach]);
        }
        if(!nearMates?.length){
          if(!at){at=[s.a[0]+(s.b[0]-s.a[0])*.5/steps,s.a[1]+(s.b[1]-s.a[1])*.5/steps];id=s.t.id;}
          uncoupled+=len;
          continue;
        }
        const perSample=sp&&nearMates.length>16&&steps>4;
        for(let k=0;k<steps;k++){
          const q=[s.a[0]+(s.b[0]-s.a[0])*(k+.5)/steps,s.a[1]+(s.b[1]-s.a[1])*(k+.5)/steps];
          const cands=perSample?sp.query([q[0]-reach,q[1]-reach,q[0]+reach,q[1]+reach]):nearMates;
          let coupled=false;
          for(let j=0;j<cands.length;j++){const o=cands[j];if(dist(q,project(q,o.a,o.b))-o.w/2-s.w/2<=m.most+EPS){coupled=true;break;}}
          if(!coupled){uncoupled+=len/steps;if(!at){at=q;id=s.t.id;}}
        }
      }
      if(rule&&uncoupled-EPS>R.most(rule.c.maxUncoupled)&&(!worst||uncoupled>worst.actual))worst={r:rule.r,id,title:"Differential pair "+p.name,what:"Uncoupled length",actual:uncoupled,required:rule.c.maxUncoupled,limit:"max",at};
    }
    return worst;
  }
  function diffPairCheck(geo,R,flag,board,zText,netSet,held){
    const byNet=new Map(),strictCrossing=globalThis.WaffleGeometry.strictCrossing;
    // At this magnitude in mm, endpoint projection rounds by far less than EPS.
    const boundsLimitMm=1e6;
    const boundedSegment=({a,b,w})=>Math.max(w,Math.abs(a[0]),Math.abs(a[1]),Math.abs(b[0]),Math.abs(b[1]))<=boundsLimitMm;
    const segBox=(a,b,w)=>{const r=w/2;return [Math.min(a[0],b[0])-r,Math.min(a[1],b[1])-r,Math.max(a[0],b[0])+r,Math.max(a[1],b[1])+r];};
    for(const t of geo.tracks){if(!R.pairOfNet.has(t.net)||!(t.width>0)||t.points.length<2)continue;
      const list=byNet.get(t.net)||byNet.set(t.net,[]).get(t.net),cut=globalThis.WaffleRigidFlex?.piecesAlong,layer=t.item.layer||"Top";
      for(let n=1;n<t.points.length;n++){const a=t.points[n-1],b=t.points[n],pieces=cut?cut(board,[a,b]):null;
        if(pieces)for(const q of pieces)list.push({t,a:q.a,b:q.b,w:t.width,layer,stack:q.stack,box:segBox(q.a,q.b,t.width),idx:list.length});
        else list.push({t,a,b,w:t.width,layer,stack:null,arc:t.arc,box:segBox(a,b,t.width),idx:list.length});}}
    const groupByLayer=segs=>{
      const m=new Map();
      for(const s of segs){let l=m.get(s.layer);if(!l)m.set(s.layer,l=[]);l.push(s);}
      return m;
    };
    const earlier=(a1,b1,a2,b2)=>a1<a2||(a1===a2&&b1<b2);
    for(const p of R.pairs.values()){
      if(netSet&&!netSet.has(p.positive)&&!netSet.has(p.negative))continue;
      const P=byNet.get(p.positive)||[],N=byNet.get(p.negative)||[];if(!P.length&&!N.length)continue;
      const rulesByLayer=new Map();
      const ruleAt=(layer,stack)=>{
        let byStack=rulesByLayer.get(layer);
        if(!byStack)rulesByLayer.set(layer,byStack=new Map());
        if(byStack.has(stack))return byStack.get(stack);
        const r=pairRule(R,p,layer);
        const c=r&&constraint(r,layer,null,board,R.profiles,stack);
        const found=r?{r,c,pf:profileAt(r,layer,board,R.profiles,stack),least:R.least(c.gapMin),most:R.most(c.gapMax)}:null;
        byStack.set(stack,found);
        return found;
      };
      const widthSeen=new Set();
      for(const s of [...P,...N]){
        const m=ruleAt(s.layer,s.stack);if(!m||widthSeen.has(s.t.obj))continue;
        if(s.w+EPS<R.least(m.c.widthMin)){widthSeen.add(s.t.obj);flag(m.r,{id:s.t.id,title:"Pair "+p.name+" · "+s.t.label,what:"Pair width",actual:s.w,required:m.c.widthMin,limit:"min",at:s.t.at});}
        else if(m.c.widthMax!=null&&s.w-EPS>R.most(m.c.widthMax)){widthSeen.add(s.t.obj);flag(m.r,{id:s.t.id,title:"Pair "+p.name+" · "+s.t.label,what:"Pair width",actual:s.w,required:m.c.widthMax,limit:"max",at:s.t.at});}
      }
      const pByLayer=groupByLayer(P),nByLayer=groupByLayer(N),gaps=new Map();
      const evaluatePair=(a,b,m)=>{
        const c=closestSegments(a.a,a.b,b.a,b.b),chords=Math.max(0,c.d-a.w/2-b.w/2);
        const g=nearLimit(chords,m.least,arcSlack(a,b))?Math.max(0,sideGap(a.a,a.b,a.arc,b.a,b.b,b.arc)-a.w/2-b.w/2):chords;
        if(g+EPS<m.least){
          // Clearance holds these two tracks: a pair rule from Altium guides routing, and Waffle's default adds nothing to "Pair clearance".
          if(!m.pf&&(R.altium().has(m.r.id)||held&&!held.limit(p,a.layer).judged&&held.free(a.t,b.t)))return;
          const key=a.t.obj+"/"+b.t.obj,prev=gaps.get(key);
          const oa=prev&&earlier(prev.oa,prev.ob,a.idx,b.idx)?prev.oa:a.idx,ob=prev&&earlier(prev.oa,prev.ob,a.idx,b.idx)?prev.ob:b.idx;
          if(!prev||prev.kind!=="gap"||g<prev.v.actual||(g===prev.v.actual&&earlier(a.idx,b.idx,prev.aIdx,prev.bIdx))){
            gaps.set(key,{kind:"gap",aIdx:a.idx,bIdx:b.idx,oa,ob,v:{r:m.r,id:a.t.id,otherId:b.t.id,title:"Pair "+p.name+" · "+a.t.label+" ↔ "+b.t.label+(m.pf?zText(m.pf,{w:a.w,s:g}):""),what:"Pair gap",actual:g,required:m.c.gapMin,limit:"min",at:mid(c.pa,c.pb)}});
          } else if(oa!==prev.oa||ob!==prev.ob){prev.oa=oa;prev.ob=ob;}
        }else if(m.pf&&m.c.gapMax!=null&&g-EPS>m.most&&g<2*m.c.gapMax){
          const ux=a.b[0]-a.a[0],uy=a.b[1]-a.a[1],vx=b.b[0]-b.a[0],vy=b.b[1]-b.a[1],lu=Math.hypot(ux,uy),lv=Math.hypot(vx,vy);
          if(lu>EPS&&lv>EPS&&Math.abs(ux*vy-uy*vx)/(lu*lv)<.05){
            const key=a.t.obj+"/"+b.t.obj,prev=gaps.get(key);
            const oa=prev&&earlier(prev.oa,prev.ob,a.idx,b.idx)?prev.oa:a.idx,ob=prev&&earlier(prev.oa,prev.ob,a.idx,b.idx)?prev.ob:b.idx;
            if(!prev||(prev.kind==="imp"&&earlier(a.idx,b.idx,prev.aIdx,prev.bIdx))){
              gaps.set(key,{kind:"imp",aIdx:a.idx,bIdx:b.idx,oa,ob,v:{r:m.r,id:a.t.id,otherId:b.t.id,title:"Pair "+p.name+" · "+a.t.label+" ↔ "+b.t.label+zText(m.pf,{w:a.w,s:g}),what:"Impedance gap",actual:g,required:m.c.gapMax,limit:"max",at:mid(c.pa,c.pb)}});
            } else if(oa!==prev.oa||ob!==prev.ob){prev.oa=oa;prev.ob=ob;}
          }
        }
      };
      const pairReach=m=>Math.max(0,m.c.gapMin||0,m.pf&&m.c.gapMax!=null?2*m.c.gapMax:0);
      for(const [layer,LP] of pByLayer){
        const LN=nByLayer.get(layer);if(!LN)continue;
        if(LP.length*LN.length<=64){
          for(const a of LP){
            const m=ruleAt(a.layer,a.stack);if(!m)continue;
            const bndA=boundedSegment(a);
            let loX=-Infinity,loY=-Infinity,hiX=Infinity,hiY=Infinity;
            if(bndA){
              const pad=a.w/2+pairReach(m)+2*CHORD;
              loX=Math.min(a.a[0],a.b[0])-pad;loY=Math.min(a.a[1],a.b[1])-pad;
              hiX=Math.max(a.a[0],a.b[0])+pad;hiY=Math.max(a.a[1],a.b[1])+pad;
            }
            for(const b of LN){
              const r=b.w/2;
              const outside=(b.a[0]<loX-r&&b.b[0]<loX-r)||(b.a[0]>hiX+r&&b.b[0]>hiX+r)||(b.a[1]<loY-r&&b.b[1]<loY-r)||(b.a[1]>hiY+r&&b.b[1]>hiY+r);
              // The legacy zero branch can report a crossing for disjoint nearly collinear segments.
              if(outside&&boundedSegment(b)&&!strictCrossing(a.a,a.b,b.a,b.b))continue;
              evaluatePair(a,b,m);
            }
          }
        }else{
          const bp=[],up=[],bn=[],un=[];
          let maxReach=0;
          for(const a of LP){
            const m=ruleAt(a.layer,a.stack);if(!m)continue;
            if(boundedSegment(a)){
              bp.push(a);
              const reach=pairReach(m);
              if(reach>maxReach)maxReach=reach;
            }else up.push(a);
          }
          if(!bp.length&&!up.length)continue;
          for(const b of LN){if(boundedSegment(b))bn.push(b);else un.push(b);}
          if(bp.length&&bn.length){
            pairs(bp.concat(bn),maxReach+2*CHORD+EPS,(a,b)=>{
              const m=ruleAt(a.layer,a.stack);
              const reach=pairReach(m)+2*CHORD+EPS;
              if(a.box[0]-b.box[2]>reach||b.box[0]-a.box[2]>reach||a.box[1]-b.box[3]>reach||b.box[1]-a.box[3]>reach)return;
              evaluatePair(a,b,m);
            },bp.length);
          }
          for(const a of up){const m=ruleAt(a.layer,a.stack);for(const b of LN)evaluatePair(a,b,m);}
          for(const a of bp){const m=ruleAt(a.layer,a.stack);for(const b of un)evaluatePair(a,b,m);}
        }
      }
      const ordered=[...gaps.values()].sort((x,y)=>x.oa-y.oa||x.ob-y.ob);
      for(const {v:{r,...v}} of ordered)flag(r,v);
      const worst=diffPairUncoupled(p,[[P,nByLayer],[N,pByLayer]],ruleAt,R);
      if(worst){const {r,...v}=worst;flag(r,v);}
    }
  }
  // Legacy check: clearance (poured copper's too), width and via rules only. Issue records keep the version 1 keys:
  // rule is "clearance", "trackWidth", "viaDrill" or "viaDiameter". copper names poured copper without a polygon.
  function check(doc,defs,rules=defaults()) {
    validate(rules,{allowFuture:true,allowUnknown:true});
    if(doc.kind!=="pcb")throw Error("Open a PCB layout to check board rules.");
    const out=checkBoard(doc,defs,rules,{types:["clearance","width","viaStyle"],legacyLabels:true,limit:Infinity});
    const key=v=>v.type==="clearance"||v.type==="pourClearance"?"clearance":v.type==="width"?"trackWidth":v.field==="diameter"?"viaDiameter":"viaDrill";
    const issues=out.violations.map(v=>{
      const issue={rule:key(v),id:v.id,title:v.title,actual:v.actual,required:v.required,source:v.source??v.ruleName};
      if(v.otherId)issue.otherId=v.otherId;if(v.copper)issue.copper=v.copper;if(v.limit==="max")issue.limit="max";
      if(v.said?.title)issue.said={title:v.said.title};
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
      if(f.kind==="length"){if(v!=null&&!(r.type==="matchedLengths"&&f.key==="pairTolerance"&&!r.withinPair))parts.push(f.label+"="+len(v));}
      else if(f.kind==="ps"){if(v!=null&&!(r.type==="matchedDelays"&&f.key==="pairTolerance"&&!r.withinPair))parts.push(f.label+"="+v+"ps");}
      else if(f.kind==="volts")parts.push("Supply voltage="+v+"V");
      else if(f.kind==="amps")parts.push(v>0?"Current="+v+"A":"Current=Net or Class currents");
      else if(f.kind==="bool"){if(v!=null)parts.push(f.label.replace(/ \(.*\)$/,"")+"="+(v?"Yes":"No"));}
      else if(f.kind==="choice"){if(!(r.type==="polygonConnect"&&r.style==="polygon"&&f.key!=="style"))parts.push(f.label+"="+(f.options.find(([k])=>k===v)?.[1]||v));}
      else if(f.kind==="integer")parts.push(f.label+"="+v+(f.unit||""));
      else if(f.kind==="profile"){if(v)parts.push("Impedance profile="+v);}
      else if(f.kind==="layers")parts.push(v.length?"Not on "+v.map(layerLabel).join(", "):"All layers");
      else if(f.kind==="dfaMatrix")parts.push("Matrix="+v.length+(v.length===1?" package pair":" package pairs"));
      else if(f.kind==="clearanceMatrix"){if(v)for(const k of CLEAR_PAIRS)if(own(v,k)){const [a,b]=k.split("-");parts.push(clearLabel(a)+"–"+clearLabel(b)+"="+len(v[k]));}}
      else if(f.kind==="connectTable"){for(const [k,row] of Object.entries(v))parts.push(CONNECT_KINDS.find(([x])=>x===k)[1]+"{"+Object.entries(row).map(([a,b])=>a+"="+(typeof b==="number"&&a!=="entries"&&a!=="angle"?len(b):b)).join(",")+"}");}
      else if(v&&Object.keys(v).length)parts.push(Object.keys(v).length+(Object.keys(v).length===1?" layer override":" layer overrides"));
    }
    return parts;
  }
  function constraintText(r,unit="mm"){return constraintParts(r,unit).join(" ")||"No attributes";}
  function constraintLabel(r,unit="mm"){
    return constraintParts(r,unit).map(p=>p.replace("="," ").replace(/(\d)(mm|mil|ps|V|A|µm|°C)(?!\w)/g,"$1\u00a0$2")).join(" · ")||"No values to set";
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

  // ---------------------------------------------------------------- display units and board layers
  function initialUnit(ctx){
    const u=typeof ctx?.units==="function"?ctx.units():ctx?.units??ctx?.project?.units;
    if(u==="mil"||u==="mm")return u;
    try{const s=localStorage.getItem("atrium.rules.units");if(s==="mil"||s==="mm")return s;}catch{/* storage unavailable */}
    return "mm";
  }
  function rememberUnit(u){try{localStorage.setItem("atrium.rules.units",u);}catch{/* storage unavailable */}}
  // The board's copper layers, Top to Bottom: its stack's (stored, or derived from its objects, footprints and
  // pours) and any more its objects are on. index: the layers and footprints of its objects, when a caller keeps
  // them (drc-online.js layerKeeper), read instead of the objects.
  function boardLayers(doc,defs,index){
    const s=new Set(["Top","Bottom"]);
    try{
      for(const n of globalThis.WaffleStackup?.copperLayers?.(doc,defs,index)||[])if(copperIndex(n)!=null)s.add(n);
    }catch{/* the stackup module is optional */}
    if(index){for(const l of index.stackLayers.keys())if(l>0&&l<127)s.add("Inner "+l);}
    else for(const i of doc.items){for(const l of [i.layer,i.fromLayer,i.toLayer])if(copperIndex(l)!=null)s.add(l);}
    return [...s].sort((a,b)=>copperIndex(a)-copperIndex(b));
  }
  // What a check kept between edits (the online engine and its boxes, the pour clearance session, the track end
  // checks) reads that no edited row says: by name, for a comparison at every update. One that moved is a whole pass.
  //   copper layers: those in use and their order, from the stored stack or, without one, from every object,
  //     footprint and pour. They say which lands a stacked via or pad has, however far away the edit is.
  //   lettering: the glyph source and the module that draws it. A text's box and copper follow it.
  //   board dependencies (key): what the journal counts (the library, the project, the board's own fields).
  // layers: the board's, where a caller keeps them (drc-online.js layerKeeper).
  const boardInputs=(doc,defs,{key=null,layers=boardLayers(doc,defs)}={})=>
    ({"copper layers":String(layers),"lettering":globalThis.WafflePCBText?.lettering()??null,"board dependencies":key});
  const inputMoved=(last,key)=>Object.keys(key).find(k=>last[k]!==key[k])??null;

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
      for(const p of pads){land(p.kind?p:{...p,kind:"pad"},i,"pad");if(p.kind==="via")land(p,i,"via");}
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
      for(const [id,r] of a)if(b.get(id)?.json!==r.json||b.get(id).replaces!==r.replaces)ids.add(id);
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
  // A thread's copper features of a board, for its consumers (the certificate store, the pour clearance
  // session): extract()'s copper, holes and bores of one item, with {project, planeHoles: true}, made when they are
  // read. A consumer keeps the item's row (an edit gives a board mirror a new row) and what it needs of each
  // feature between checks, its box above all, and asks for the feature again: the same row under the same
  // inputs gives the same features. At most FEATURE_ITEMS items' are held, so a pass over the
  // whole board goes through its features without holding them all; the thread lets them go after each request
  // (release()). layers(s): the board's copper layers as the online engine keeps them (extract's stackKeys); another
  // list lets them go too, and so do other regions of a rigid-flex board, which are read with the first item. The
  // features are shared: a consumer writes to none.
  const FEATURE_ITEMS=8192;
  function featureTable(){
    let stackKeys={},regions;
    const held=new Map(),NONE=Object.freeze([]),release=()=>held.clear();
    return Object.freeze({
      layers(s){if(String(s.layers)!==String(stackKeys.layers))release();stackKeys=s;},
      of(doc,defs,item,project){
        if(stackKeys.regions===undefined)stackKeys.regions=WaffleLayers.regionsOf(doc);
        if(stackKeys.regions!==regions){release();regions=stackKeys.regions;}
        let e=held.get(item);
        if(e)return e;
        const g=extract(doc,defs,{items:[item],project,planeHoles:true,silk:false,lists:false,stackKeys});
        e={copper:g.copper.length?g.copper:NONE,holes:g.holes.length?g.holes:NONE,bores:g.bores.length?g.bores:NONE};
        if(held.size>=FEATURE_ITEMS)held.clear();
        held.set(item,e);
        return e;
      },
      release,
      size:()=>held.size
    });
  }
  const kit=Object.freeze({featureTable,boardInputs,inputMoved,membership,ruleSubjects,allScope,scopePlans,scopeDiagnostic,extract,copperSubject,padCore,openingFeature,maskSides,scopeObjects,pairs,gap,boreGap,pieceGap,nearLimit,arcSlack,MAX_SLACK,rank,feature,slotRing,compile,migrate,clearanceGap,wallGap,clearanceSubject,clearanceLimit,clearanceMax,needsClearancePairs,clearKey,copperIndex,layerSpan,closestSegments,containsConvex,sideCount,sideA,sideB,boardEdges,subjectNets,thermalTargets,judgement,EPS});
  return {kit,defaults,validate,setAside,check,make,placeRule,precedence,scopeCopy,presetRuleKey,materializePresetRules,
    create,migrate,fromFile,normalize,effective,drc,shortFindings,unroutedFindings,netLengths,staleTeardrops,fillPieces,
    query,resolver,sizeVia:A.preferredViaSize,netClasses,diffPairs,matchedGroups,detectDiffPairs,stored,store,altiumRules,widthLimits,clearanceLimits,looseObjects,looseText,leastClearance,pairClearance,PAIR_CLEARANCE,neckLength,NECK_DEFAULT,
    compiled:compiledRules,outsideReads,sameOutsideReads,checkBoard,checkBoardSteps,drcSteps,drain,reportInput,surroundings,unrecorded,readModules:READ_MODULES,modulesFor,measuresBodies,/* hs-xsignals */isXsScope:XS_SCOPE,topologyChecked:[...TOPO_CHECKED],
    expansion,expansionResolver,maskRuleResolver,checkSelected,onlyInBatch,checkOff,defaultsLeft,WHILE_DEFAULT,stockRule,checkMode,OPT_IN,NET_WIDE,NET_SCOPED_TYPES,BATCH_ONLY,itemNetIndex,updateNetIndex,violationNets,flexModel:boardRegions,expandNetClosure,netSubDocument,describe,constraintText,constraintLabel,sentence,scopeQuery,layerLabel,scopeCoverage,
    clearanceKinds:CLEAR_KINDS.map(([k,label])=>({key:k,label})),clearanceKey:clearKey,clearanceGap,clearanceMax,clearanceRoute,
    types:TYPES,categories:CATEGORIES,scopeKinds:SCOPE_KINDS,checkedTypes:[...CHECKED],RULE_READS,rulesReadingKinds,rulesReadingPours,pourChecks,featuresOf,DEFAULT_RULE_SET,ruleSetOf,ruleActive,
    units:{parse:parseLength,format:formatLength,formatValue,value:lengthValue,initial:initialUnit,remember:rememberUnit},
    // The Rules and Constraints Editor (rules-editor.js) reads these too.
    ALL_CHECK_TYPES,BUILTIN_CHECKS,CHECKABLE_TYPES,fullyChecked,flexAsked,isCheckableType,ORDER,MAX_LENGTH,CLEAR_KINDS,CK_INDEX,CONNECT_KINDS,CONNECT_KEYS,layerValueKey,
    boardLayers,boardNets,canonical,checkField,checkLength,checkRanges,emptyScopes,optedIn,sideSpan,newId,cmp,own,plain,setOwn,
    // The Altium rule conversion (altium-rule-conversion.js) reads these too.
    MIL,TO_MM,TOPOLOGY,checkRule};
})();
WaffleKernelHost.provide("rulesEngine", globalThis.WaffleRules);
// The project rule book (project-rules.js) is the store a board's rules come from, and the signal model
// (signals.js) holds its classes and pairs; the browser loads them with this (lazy.js WaffleRules), CommonJS
// loaders (tests, tools) load them here.
// @ts-ignore: CommonJS only
if(typeof module!=="undefined"&&typeof require==="function")for(const [g,f] of [["WaffleDesignQueryRecord","../../kernel/records/design-query-record.js"],["WaffleNetIntent","../insights/net-intent.js"],["WaffleSignals","../../kernel/model/signals.js"],["WaffleProjectRules","../../kernel/records/project-rules.js"]])if(!globalThis[g])require(f);
