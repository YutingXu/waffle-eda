"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
for (const file of ["model","parts","spatial","altium-rules","rules","connectivity","zip","keymap",
  "uuid-v7","link-record","proposal","commit", "headless-keeper", "atrium-api","extension-host-worker","extensions","butter","packages/ai-assistant/agent-brief","butter-ai"]) require(require("../support/app-source-paths.cjs").appFile(file + ".js"));
require("../../app/extensions/manifests.js");
const {realmWorker,realms} = require("../extensions/extension-realm.js");
const X = WaffleExtensions, AI = WaffleAIProviders;
const base = path.resolve(__dirname,"../../extensions/examples/ai-provider");
const pkg = Object.fromEntries(["waffle-extension.json","provider.js"].map(file => [file,fs.readFileSync(path.join(base,file),"utf8")]));
const id = "waffle.local-ai-example:local";
const projectId = "01952010-a000-7000-8000-000000000001";
const documentId = "01952010-a000-7000-8000-000000000002";
const componentId = "01952010-a000-7000-8000-000000000003";
const otherDocument = "01952010-a000-7000-8000-000000000004";
const sample = {id:projectId, documents:[{id:documentId,kind:"pcb",items:[{id:componentId,kind:"part",ref:"U1"}]}], library:[]};
let enabled = false, current = true, network = 0, toolCalls = 0;
globalThis.WafflePrefs = {get: name => name === "butter.ai" && enabled};
X.attach({project:() => sample, documentId:() => documentId, revision:() => 1, selection:() => new Set([componentId]), info() {}},
  {createWorker:realmWorker, fetch() {network++; throw Error("No provider networking in this test.");},
    consent: request => request.kind === "install" ? {"ai:provider":true} : true});

async function credentialCancellation(manifest,provider) {
  const owner = "waffle.credential-fixture", id = owner + ":local", networkPermission = "network:provider.invalid";
  const bundle = {
    "waffle-extension.json":JSON.stringify({...manifest,id:owner,permissions:["ai:provider",networkPermission],
      contributes:{aiProviders:[{...provider,hosts:["provider.invalid"],auth:"bearer"}]}}),
    "provider.js":`module.exports.respond = async () => {
      await fetch("https://provider.invalid/approved");
      return {type:"answer",text:"Offline response."};
    };`
  };
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => {resolve = done;});
    return {promise,resolve};
  };
  let lookup = deferred(), credential = deferred(), beginFetch = deferred(), fetchCount = 0;
  let abort, expected = "offline-fixture-credential";
  globalThis.WaffleHost = {async aiCredential(operation) {
    if (operation === "load") {lookup.resolve(); return credential.promise;}
    return {available:true,configured:operation === "configure",maxBytes:4096};
  }};
  X.attach({project:() => sample, documentId:() => documentId, revision:() => 1, selection:() => new Set([componentId]), info() {}},
    {createWorker:realmWorker,fetch:(_,options) => {
      fetchCount++;
      assert.deepEqual(options.headers,[["Authorization","Bearer " + expected]]);
      abort = options.signal;
      beginFetch.resolve();
      return new Promise((_,reject) => abort.addEventListener("abort",() => reject(Error("Cancelled")),{once:true}));
    },consent:() => ({"ai:provider":true,[networkPermission]:true})});
  await X.install(bundle);
  const pending = X.askAI(id,{},() => true);
  const staleLookup = assert.rejects(pending,error => error.code === "stale_source");
  await lookup.promise;
  await X.grant(owner,"ai:provider",false);
  await X.grant(owner,"ai:provider",true);
  await staleLookup;
  assert.equal(realms.at(-1).terminated,true);
  credential.resolve(expected);
  await new Promise(resolve => setTimeout(resolve,0));
  assert.equal(fetchCount,0,"a late credential cannot restart the old request");

  lookup = deferred(); credential = deferred();
  const inFlight = X.askAI(id,{},() => true);
  const staleFetch = assert.rejects(inFlight,error => error.code === "stale_source");
  await lookup.promise;
  credential.resolve(expected);
  await beginFetch.promise;
  await X.grant(owner,networkPermission,false);
  await X.grant(owner,networkPermission,true);
  await staleFetch;
  assert.equal(abort.aborted,true,"revocation aborts the trusted fetch");
  assert.ok(!JSON.stringify(realms.at(-1).sent).includes(expected),"the broker does not send the key to the worker");

  lookup = deferred(); credential = deferred();
  const missing = assert.rejects(X.askAI(id,{},() => true),error => error.code === "credential_missing");
  await lookup.promise;
  credential.resolve(null);
  await missing;
  globalThis.WaffleHost.aiCredential = () => Promise.reject(Error("Mocked credential-store error."));
  await assert.rejects(X.askAI(id,{},() => true),error => error.code === "credential_unavailable");
  assert.equal(fetchCount,1);

  require("../../app/packages/ai-assistant/ai-provider-desktop.js");
  const account = X.credentialAI(id,"configure");
  assert.ok(account);
  globalThis.WaffleHost.aiCredential = async (operation,selected) => {
    assert.equal(selected,account);
    return {available:true,configured:operation === "configure",maxBytes:4096};
  };
  assert.equal((await WaffleAIProvidersDesktop.credential(id,"configure")).configured,true);
  await X.grant(owner,"ai:provider",false);
  assert.equal(X.credentialAI(id,"configure"),null);
  assert.deepEqual(await WaffleAIProvidersDesktop.credential(id,"forget"),{available:true,configured:false,maxBytes:4096});
}

// The assistant's rule check, with the app's own transport and rule check: findings of pads and tracks, and of poured
// copper, which has no id to name it when it belongs to no polygon.
async function ruleCheck() {
  for (const file of ["pcb-pours","drc-pours","drc","ai-provider-desktop"]) require(require("../support/app-source-paths.cjs").appFile(file + ".js"));
  const project = Waffle.project("Rule check"), doc = project.documents.find(row => row.kind === "pcb");
  const track = (net,x) => ({id:Waffle.id("t"),kind:"track",net,layer:"Top",width:.2,points:[[x,2],[x,4]]});
  const [a,b,c] = [track("A",2),track("B",2.3),track("C",12)];
  const region = (net,x) => WafflePCBPours.region([[[x,1],[x + 4,1],[x + 4,5],[x,5]]],"Top",net,{});
  Object.assign(doc,{outline:[[0,0],[40,0],[40,30],[0,30]],items:[a,b,c],sourcePourSignature:"0".repeat(16),
    pcbDrawing:{annotations:{},pours:[region("GND",10),region("VCC",20),region("GND",22)]}});
  const kept = ["WaffleNavHost","WaffleExtensions","WaffleLazy"].map(name => [name,globalThis[name]]);
  Object.assign(globalThis,{WaffleNavHost:{project:() => project,defs:() => new Map()},WaffleLazy:{need:async name => globalThis[name]},
    WaffleExtensions:{permissionAI:() => ({current:() => true,onChange:() => () => {}})}});
  try {
    const context = {project,documentId:doc.id,selection:[],revision:1,isCurrent:() => true};
    const transport = WaffleAIProvidersDesktop.transport(context,{tools:["run_drc"]},id);
    let rows;
    const answer = await AI.capture({provider:id,prompt:"What breaks a rule?"},context,{...transport,provider:(_,input) => {
      rows = input.reads[0]?.rows;
      return rows ? {type:"answer",text:"Checked.",citations:rows.map(row => row.citation)} : {type:"tools",calls:[{tool:"run_drc",args:{}}]};
    }});
    transport.close();
    const clearance = rows.filter(row => row.rule === "Clearance").map(({citation,document_id,...row}) => row);
    assert.deepEqual(clearance.filter(row => row.id).map(row => [row.id,row.title]),[[a.id,undefined]],"two tracks: an id names the finding");
    assert.deepEqual(clearance.filter(row => !row.id).map(row => [row.title,row.object_id,row.actual,row.required]).sort(),
      [["Poured copper GND (Top) ↔ Poured copper VCC (Top)",undefined,0,.2],["Poured copper GND (Top) ↔ Track (Top Layer) C",c.id,0,.2]],
      "poured copper: its title, and the track it touches");
    const cited = answer.citations.filter(row => row.evidence.row.object_id === c.id);
    assert.ok(cited.length && cited.every(row => row.url?.endsWith("/" + c.id)),"such a finding can be opened at the track");
  } finally {
    for (const [name,value] of kept) globalThis[name] = value;
  }
}

require("../support/async-suite.cjs")(async () => {
  const manifest = JSON.parse(pkg["waffle-extension.json"]);
  assert.throws(() => X.validateManifest({...manifest,permissions:[]},pkg), /ai:provider/);
  const provider = manifest.contributes.aiProviders[0];
  assert.throws(() => X.validateManifest({...manifest,contributes:{aiProviders:[{...provider,hosts:["ungranted.invalid"]}]}},pkg), /network hosts/);
  assert.throws(() => X.validateManifest({...manifest,contributes:{aiProviders:[{...provider,auth:"bearer"}]}},pkg), /exact HTTPS/);

  const start = performance.now();
  await X.install(pkg);
  assert.deepEqual(X.providersAI(),[]);
  assert.ok(!X.workers.some(worker => worker.pool.startsWith("ai:")));
  await assert.rejects(WaffleButter.run("butter.ai.providers"), err => err.code === "butter_disabled");
  const offMs = performance.now() - start;

  enabled = true;
  assert.deepEqual(X.providersAI().map(row => row.id),[id]);
  assert.equal(X.credentialAI(id),null);
  const context = {project:sample,documentId,selection:[componentId],revision:4,isCurrent:() => current};
  const request = {provider:id,prompt:"Which parts are in the approved view?"};
  const transport = {
    decision:{providers:[id],documents:[documentId],objects:[componentId],fields:["id","kind","documentId"],tools:["query"]},
    provider:(providerId,input) => X.askAI(providerId,input,() => current),
    tool(name,args,scope) {
      toolCalls++;
      assert.equal(name,"query");
      assert.deepEqual(args,{scope:"part"});
      assert.deepEqual(scope.documents,[documentId]);
      return [
        {documentId,id:componentId,kind:"part",ungranted:"Drop this unknown field"},
        {documentId:otherDocument,id:otherDocument,kind:"part"}
      ];
    }
  };
  const begin = performance.now();
  const answer = await AI.capture(request, context, transport);
  const callMs = performance.now() - begin;
  assert.equal(answer.text,"Read 1 approved row.");
  assert.equal(answer.citations[0].url,`waffle://${projectId}/${componentId}`);
  assert.equal(answer.citations.length,1);
  assert.equal(toolCalls,1);
  assert.equal(network,0);
  assert.ok(!X.workers.some(worker => worker.pool.startsWith("ai:")));

  // A provider is told what a local agent is told: the instructions, its part of the thread, and the whole question.
  let heard;
  const long = "Which parts? ".repeat(500).trim();
  await AI.capture({...request,prompt:long,record:"Record of this thread"},context,{...transport,provider:(_,input) => {
    heard = input; return {type:"answer",text:"Read."};
  }});
  assert.deepEqual([heard.question,heard.record,heard.instructions],[long,"Record of this thread",WaffleAgentBrief.INSTRUCTIONS]);

  const incoming = input => input.reads.length ? {type:"answer",text:"password: test-sentinel",citations:["bad-link"]} :
    {type:"tools",calls:[{tool:"query",args:{scope:"part",documentId:otherDocument}}]};
  await assert.rejects(AI.capture(request,context,{...transport,provider:(_,input) => incoming(input)}),
    err => err.code === "invalid_arguments");
  await assert.rejects(AI.capture(request,context,{...transport,
    decision:{...transport.decision,documents:[otherDocument]}}),err => err.code === "permission_denied");
  await assert.rejects(AI.capture(request,context,{...transport,provider:() => {
    current = false; return {type:"answer",text:"This stale result must be discarded."};
  }}),err => err.code === "stale_source");
  assert.equal(toolCalls,1);
  current = true;
  const cited = await AI.capture(request,context,{
    ...transport,
    provider:(_,input) => input.reads.length ? {type:"answer",text:"Citing projected evidence.",
      citations:["invalid",...input.reads.flatMap(read => read.rows.map(row => row.citation))]} : {
      type:"tools",calls:[{tool:"query",args:{scope:"part"}},{tool:"query",args:{scope:"part"}}]
    },
    tool:() => Array.from({length:16},(_,index) => ({documentId,id:"legacy-" + index,kind:"part",excluded:"private"}))
  });
  assert.equal(cited.citations.length,16);
  assert.equal(cited.citationsOmitted,16);
  assert.deepEqual(cited.citations[0],{ticket:"t1.1",evidence:{tool:"query",row:{documentId,id:"legacy-0",kind:"part"}}});
  assert.equal(AI.redact("password: test-sentinel"),"[redacted]");
  current = true;
  await X.setEnabled("waffle.local-ai-example",false);
  await assert.rejects(X.askAI(id,{},() => true), /unavailable/);
  assert.deepEqual(X.providersAI(),[]);
  if (typeof AbortController === "function") await credentialCancellation(manifest,provider);
  await ruleCheck();
  // S4-6: butter.ai.draft must refuse locked (released/obsolete) revisions.
  const lockedProject = Waffle.clone(sample);
  lockedProject.revision = {id: "rev-a", letter: "A", status: "released", date: "2026-12-30", root: "0".repeat(32)};
  const draftSpec = {id: "draft", kind: "edit", contract: {surfaces: ["editor", "mcp"], modes: ["plan"], schema: {type: "object", properties: {componentId: {type: "string"}, documentId: {type: "string"}, field: {type: "string"}, value: {}}, required: ["componentId", "field", "value"]}}};
  assert.throws(
    () => WaffleButter.invoke("ai", draftSpec, {componentId, documentId, field: "value", value: "20k"}, {project: lockedProject, documentId, selection: [componentId], source: "editor", mode: "plan", revision: 1, scope: {}}, r => r),
    err => err.code === "read_only_revision" && /read-only/i.test(err.message),
    "butter.ai.draft refuses locked revision"
  );
  console.log("AI provider consent, scoped citations, stale/refused calls, redaction and idle termination passed.");
  console.log("Local off install/check " + offMs.toFixed(1) + " ms; isolated two-turn tool request " + callMs.toFixed(1) + " ms.");
});
