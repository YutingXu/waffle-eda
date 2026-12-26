"use strict";
// Design Rule Check panel (Tools › Design rule check). The rule engine lives in
// rules.js (WaffleRules.drc) so the MCP runner can use it without the UI. This
// panel lists violations grouped by rule, like Altium's Messages panel, locates
// them on the board and exports an HTML report.
globalThis.WaffleDRC = (() => {
  const R=()=>globalThis.WaffleRules;
  // WaffleDRC.run(board, defs, rules?, options?) — same as WaffleRules.drc.
  const run=(doc,defs,rules,options)=>R().drc(doc,defs,rules,options);

  // The modules an editor-thread check of these rules needs: the rule query compiler and the
  // optional rule modules (WaffleRules.modulesFor). Undefined when everything is loaded. An optional
  // module that fails to load is not asked for again: its rules are checked without it and the
  // result notes the missing module, so a check never waits on it twice.
  const unavailable = new Set();
  function prepare(rules, doc) {
    const lazy = globalThis.WaffleLazy;
    if (!lazy?.need) return;
    const query = !globalThis.WaffleDesignQuery && lazy.needsRuleQuery?.(rules, "pcb") ? lazy.need("WaffleDesignQuery") : null;
    const optional = (R()?.modulesFor?.(rules, doc) || []).filter(name => !unavailable.has(name)).map(name =>
      lazy.need(name).then(() => {if (!globalThis[name]) unavailable.add(name);}, () => {unavailable.add(name);}));
    if (query || optional.length) return Promise.all([query, ...optional]);
  }

  function batch(doc, defs, rules, options) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("drc", "check");
    return span ? span.run(checkBoard, doc, defs, rules, options) : checkBoard(doc, defs, rules, options);
  }
  function emptyNetResult(nets) {
    return {violations: [], rules: [], total: 0, complete: true, diagnostics: [], notes: [], unassigned: 0, excluded: 0, emptyScopes: [],
      nets: [...nets], checkedNets: [], stats: {candidates: 0, objects: 0, copper: 0, silk: 0, holes: 0, ms: 0}};
  }
  // Evaluate DRC scoped to one or more nets (and any matched-length / matched-delay / relative-delay / xSignal siblings).
  function checkNets(doc, defs, rules, nets, options = {}) {
    if (doc?.kind !== "pcb") throw Error("Open a PCB layout to check board rules.");
    const list = [...new Set((typeof nets === "string" ? [nets] : [...(nets || [])]).filter(Boolean))];
    if (!list.length) return emptyNetResult(list);
    const rulesApi = R(), netWide = rulesApi.NET_SCOPED_TYPES || [...rulesApi.NET_WIDE];
    const types = options.netWideOnly ? (options.types ? options.types.filter(t => rulesApi.NET_WIDE.has(t)) : netWide) : options.types;
    const result = batch(doc, defs, rules, {...options, ...(types ? {types} : null), netFilter: list, scopes: false});
    result.nets = list;
    return result;
  }
  function checkBoard(doc, defs, rules, options = {}) {
    const result = run(doc, defs, rules, options);
    const checkPourClearance = !options.types || options.types.includes("clearance");
    if (!checkPourClearance || !R().checkSelected(doc,"clearance",options) || !globalThis.WaffleDRCPours) {
      options.onPours?.([]);
      return result;
    }
    const netSet = result.checkedNets ? new Set(result.checkedNets) : null;
    const cap = options.limit ?? 2000, pours = options.onPours ? [] : null;
    let netIdx = options.netIndex ?? null, byId, count = 0;
    const checked = globalThis.WaffleDRCPours.verify(doc, defs, rules, {...options, onViolation(v) {
      if (netSet && !R().violationNets(v, netIdx ??= R().itemNetIndex(doc)).some(n => netSet.has(n))) return;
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
      result.notes.push("Poured clearance checks are waiting for the design rules.");
    }
    if (pours) options.onPours(pours);
    if (count) {
      result.total += count;
      result.notes.push("Poured copper checked against the Clearance rules: " +
        count + " violation" + (count === 1 ? "" : "s") + ".");
    }
    return result;
  }

  function measure(v,unit){
    const f=x=>R().units.formatValue(x,unit,v.unit,true);
    if(v.required!=null&&v.actual!=null)return (v.what?v.what+" ":"")+f(v.actual)+(v.limit==="max"?" > ":" < ")+f(v.required)+(v.target!=null?" (target "+f(v.target)+")":"");
    if(v.actual!=null)return Waffle.units.told(v,"detail",unit)+" "+f(v.actual);
    return Waffle.units.told(v,"detail",unit);
  }
  // "Clearance Constraint: (0.15mm < 0.2mm) Between Track (Top Layer) GND ↔ Pad U1-3 (Top Layer) VCC"
  function message(v,unit){
    const type=R().types[v.type],detail=measure(v,unit).trim(),title=Waffle.units.told(v,"title",unit);
    if(!type)return [title,detail].filter(Boolean).join(" · ");
    return type.title+" Constraint: ("+detail+") "+title;
  }
  function group(result){
    const byRule=new Map(result.rules.map(r=>[r.id,{rule:r,items:[]}]));
    for(const v of result.violations)byRule.get(v.ruleId)?.items.push(v);
    return [...byRule.values()];
  }

  const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  // Self-contained HTML report: summary, rules checked, then violations by rule.
  const describe=(r,rules,unit)=>{const full=rules?.list.find(x=>x.id===r.id);return full?R().describe(full,unit):r.description||r.name;};
  function report(result,{board="Board",project="",unit="mm",rules=null,ruleSet="",date=new Date()}={}){
    const fmt=x=>R().units.format(x,unit,true);
    const rows=result.rules.map(r=>"<tr><td>"+(r.ruleSet?"<small>"+esc(r.ruleSet)+" › </small>":"")+esc(describe(r,rules,unit))+"</td><td class=n>"+r.count+"</td></tr>").join("");
    const sections=group(result).filter(g=>g.rule.count).map(g=>"<h2>"+esc(describe(g.rule,rules,unit))+(g.rule.ruleSet?" <small>· rule set "+esc(g.rule.ruleSet)+"</small>":"")+" <small>("+g.rule.count+")</small></h2><table><thead><tr><th>Objects</th><th>Measured</th><th>Location ("+unit+")</th></tr></thead><tbody>"+
      g.items.map(v=>"<tr><td>"+esc(Waffle.units.told(v,"title",unit))+"</td><td>"+esc(measure(v,unit).trim())+"</td><td class=n>"+(v.at?esc(fmt(v.at[0])+", "+fmt(v.at[1])):"")+"</td></tr>").join("")+
      "</tbody></table>"+(g.rule.count>g.items.length?"<p>Only the first "+g.items.length+" violations are listed.</p>":"")).join("");
    return "<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><title>Design Rule Check · "+esc(board)+"</title><style>"+
      ":root{color-scheme:light dark;--ink:#1d2125;--muted:#5d666e;--line:#d6dadf;--paper:#fff;--soft:#f2f4f6;--bad:#b42318}"+
      "@media (prefers-color-scheme:dark){:root{--ink:#e2e2e2;--muted:#b0b0b0;--line:#474747;--paper:#1f1f1f;--soft:#2b2b2b;--bad:#ff8a80}}"+
      "body{margin:0;padding:24px;font:13px/1.45 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:var(--ink);background:var(--paper)}"+
      "h1{font-size:20px;margin:0 0 4px}h2{font-size:14px;margin:24px 0 8px}small,.meta{color:var(--muted)}table{border-collapse:collapse;width:100%;margin:6px 0}"+
      "th,td{border-bottom:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}th{background:var(--soft);font-weight:600}.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}"+
      ".total{font-size:15px;margin:12px 0}.total b{color:"+(result.total?"var(--bad)":"inherit")+"}ul{color:var(--muted)}"+
      "</style></head><body><h1>Design Rule Check</h1><p class=meta>"+esc(project?project+" · ":"")+esc(board)+(ruleSet?" · rule set "+esc(ruleSet):"")+" · "+esc(date.toISOString().replace("T"," ").slice(0,19))+" UTC · units "+unit+"</p>"+
      "<p class=total>Rule violations: <b>"+result.total+"</b></p><table><thead><tr><th>Rule</th><th class=n>Count</th></tr></thead><tbody>"+rows+"</tbody></table>"+
      (result.notes.length?"<ul>"+result.notes.map((n,i)=>"<li>"+esc(Waffle.units.told(result.notes,i,unit))+"</li>").join("")+"</ul>":"")+sections+"</body></html>";
  }
  return {run,batch,checkNets,prepare,describe,report,message};
})();
