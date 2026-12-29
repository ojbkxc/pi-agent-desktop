import assert from "node:assert/strict";
import { createJiti } from "jiti";
import test from "node:test";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true,jsx:{runtime:"automatic"}});
const { syntheticV2ProbeScope, SyntheticV2ProbePanel, SyntheticV2ProbePanelWithContext }=await jiti.import("./SyntheticV2ProbePanel.tsx");
const {queryNativeV2ProbeCapabilityWithContext}=await jiti.import("@/lib/team-contract/native-v2-capability.ts");
const React=await jiti.import("react");
const {renderToStaticMarkup}=await jiti.import("react-dom/server");
const {I18nProvider}=await jiti.import("@/hooks/useI18n");
const root="http://127.0.0.1:30142/";
const env={independentDevelopment:true,nativeBridgePresent:true,href:root};
const capability={schemaVersion:1,kind:"native-independent-v2-rehearsal-capability",edition:"independent-dev",root,feature:"independent-v2-probe",queryFeature:true,queryOptIn:true,v2OptIn:true,isolatedRunner:true,instanceId:"a".repeat(64),capabilityId:"b".repeat(64)};
const render=(Component,props)=>renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:"en"},React.createElement(Component,props)));
const issue=async()=>queryNativeV2ProbeCapabilityWithContext({...env,invoke:async(_,{requestId})=>({status:"verified",requestId,capability})});
test("only consumer-issued capability and exact independent native context may expose developer rehearsal",async()=>{
 const issued=await issue();
 assert.ok(issued);
 assert.equal(syntheticV2ProbeScope(issued,env),JSON.stringify([capability.instanceId,capability.capabilityId,root]));
 for(const invalid of [null,true,{},capability,JSON.parse(JSON.stringify(issued))])assert.equal(syntheticV2ProbeScope(invalid,env),null);
 for(const invalidEnv of [{...env,independentDevelopment:false},{...env,nativeBridgePresent:false},
  ...["http://localhost:30142/","https://127.0.0.1:30142/","http://127.0.0.1:30141/",root+"settings",root+"?a=1",root+"#probe"].map(href=>({...env,href}))]){
  assert.equal(syntheticV2ProbeScope(issued,invalidEnv),null);
 }
});
test("production wrapper has no default authority or server render entry; authorized fixture disclosure never invokes during mount/render",async()=>{
 let calls=0;
 const query=async()=>{calls++;throw Error("not called")};
 const preflight=async()=>{calls++;return null;};
 const issued=await issue();
 assert.equal(render(SyntheticV2ProbePanel,{}),"");
 assert.equal(render(SyntheticV2ProbePanel,{capability}),"");
 assert.equal(render(SyntheticV2ProbePanelWithContext,{getEnvironment:()=>env,preflight,query}),"");
 assert.equal(render(SyntheticV2ProbePanelWithContext,{capability:issued,getEnvironment:()=>({...env,nativeBridgePresent:false}),preflight,query}),"");
 const html=render(SyntheticV2ProbePanelWithContext,{capability:issued,getEnvironment:()=>env,preflight,query});
 assert.match(html,/data-testid="v2-run-probe"/);
 assert.match(html,/No native replay receipt has been requested/);
 assert.doesNotMatch(html,/data-testid="v2-accepted"|data-testid="v2-cancel-probe"/);
 assert.equal(calls,0);
});

test("root developer entry has no server-rendered capability, controls, or invocation",async()=>{
 const {SyntheticV2DeveloperEntry,SyntheticV2DeveloperEntryWithContext}=await jiti.import("./SyntheticV2DeveloperEntry.tsx");
 let reads=0,executes=0;
 const preflight=async()=>{reads++;return await issue();};
 const query=async()=>{executes++;throw Error("not called");};
 assert.equal(render(SyntheticV2DeveloperEntry,{}),"");
 assert.equal(render(SyntheticV2DeveloperEntryWithContext,{getEnvironment:()=>env,preflight,query}),"");
 assert.equal(reads,0);assert.equal(executes,0);
});
