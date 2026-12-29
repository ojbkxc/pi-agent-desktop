import assert from "node:assert/strict";
import { createJiti } from "jiti";
import test from "node:test";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true,jsx:{runtime:"automatic"}});
const { syntheticV2ProbeScope, SyntheticV2ProbePanel, SyntheticV2ProbePanelWithContext }=await jiti.import("./SyntheticV2ProbePanel.tsx");
const React=await jiti.import("react");
const {renderToStaticMarkup}=await jiti.import("react-dom/server");
const {I18nProvider}=await jiti.import("@/hooks/useI18n");
const root="http://127.0.0.1:30142/";
const env={independentDevelopment:true,nativeBridgePresent:true,href:root};
const capability={schemaVersion:1,kind:"native-independent-v2-rehearsal-capability",edition:"independent-dev",root,feature:"independent-v2-probe",queryFeature:true,queryOptIn:true,v2OptIn:true,isolatedRunner:true,instanceId:"fixture-instance-0001",capabilityId:"fixture-capability-001"};
const render=(Component,props)=>renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:"en"},React.createElement(Component,props)));
test("only a complete explicit capability and exact independent native context may expose developer rehearsal",()=>{
 assert.equal(syntheticV2ProbeScope(capability,env),JSON.stringify([capability.instanceId,capability.capabilityId,root]));
 for(const invalid of [null,true,{}, {...capability,schemaVersion:2},{...capability,edition:"compatible"},{...capability,feature:"other"},{...capability,queryFeature:false},{...capability,queryOptIn:false},{...capability,v2OptIn:false},{...capability,isolatedRunner:false},{...capability,instanceId:""},{...capability,capabilityId:"short"},{...capability,extra:true},new Proxy(capability,{ownKeys(){throw Error("invalid proxy")}})]){
  assert.equal(syntheticV2ProbeScope(invalid,env),null);
 }
 for(const invalidEnv of [{...env,independentDevelopment:false},{...env,nativeBridgePresent:false},
  ...["http://localhost:30142/","https://127.0.0.1:30142/","http://127.0.0.1:30141/",root+"settings",root+"?a=1",root+"#probe"].map(href=>({...env,href}))]){
  assert.equal(syntheticV2ProbeScope(capability,invalidEnv),null);
 }
});
test("production wrapper has no default authority or server render entry; authorized fixture disclosure never invokes during mount/render",()=>{
 let calls=0;
 const query=async()=>{calls++;throw Error("not called")};
 assert.equal(render(SyntheticV2ProbePanel,{}),"");
 assert.equal(render(SyntheticV2ProbePanel,{capability}),"");
 assert.equal(render(SyntheticV2ProbePanelWithContext,{getEnvironment:()=>env,query}),"");
 assert.equal(render(SyntheticV2ProbePanelWithContext,{capability,getEnvironment:()=>({...env,nativeBridgePresent:false}),query}),"");
 const html=render(SyntheticV2ProbePanelWithContext,{capability,getEnvironment:()=>env,query});
 assert.match(html,/data-testid="v2-run-probe"/);
 assert.match(html,/No native replay receipt has been requested/);
 assert.doesNotMatch(html,/data-testid="v2-accepted"|data-testid="v2-cancel-probe"/);
 assert.equal(calls,0);
});
