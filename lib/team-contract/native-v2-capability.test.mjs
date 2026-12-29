import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {NATIVE_V2_CAPABILITY_COMMAND,queryNativeV2ProbeCapabilityWithContext,selectNativeV2ProbeCapability,syntheticV2ProbeScope}=await jiti.import("./native-v2-capability.ts");
const root="http://127.0.0.1:30142/";
const env={independentDevelopment:true,nativeBridgePresent:true,href:root};
const cap={schemaVersion:1,kind:"native-independent-v2-rehearsal-capability",edition:"independent-dev",root,feature:"independent-v2-probe",queryFeature:true,queryOptIn:true,v2OptIn:true,isolatedRunner:true,instanceId:"a".repeat(64),capabilityId:"b".repeat(64)};
const ctx=invoke=>({...env,invoke});
const reply=(requestId,capability=cap)=>({status:"verified",requestId,capability});
test("exact correlated native-only capability is frozen and process-issued; raw/JSON clone cannot authorize",async()=>{
 let calls=0;
 const result=await queryNativeV2ProbeCapabilityWithContext(ctx(async(command,args)=>{
  calls++;assert.equal(command,NATIVE_V2_CAPABILITY_COMMAND);
  assert.deepEqual(Object.keys(args),["requestId"]);assert.match(args.requestId,/^cap-[0-9a-f-]{36}$/);
  return reply(args.requestId);
 }));
 assert.equal(calls,1);assert.ok(result);assert.equal(Object.isFrozen(result),true);
 assert.deepEqual(result,cap);assert.equal(selectNativeV2ProbeCapability(result),result);
 assert.equal(selectNativeV2ProbeCapability(cap),null);
 assert.equal(selectNativeV2ProbeCapability(JSON.parse(JSON.stringify(result))),null);
 assert.equal(syntheticV2ProbeScope(result,env),JSON.stringify([cap.instanceId,cap.capabilityId,root]));
 for(const environment of [{...env,independentDevelopment:false},{...env,nativeBridgePresent:false},{...env,href:root+"?x=1"}]){
  assert.equal(syntheticV2ProbeScope(result,environment),null);
  assert.equal(await queryNativeV2ProbeCapabilityWithContext({...environment,invoke:async()=>{calls++;return null;}}),null);
 }
 assert.equal(calls,1);
});
test("missing/unsupported/malformed/mismatched capability and host failure are silent denial",async()=>{
 const handlers=[
  async(_cmd,args)=>reply("wrong"),
  async(_cmd,args)=>reply(args.requestId,{...cap,isolatedRunner:false}),
  async(_cmd,args)=>reply(args.requestId,{...cap,v2OptIn:false}),
  async(_cmd,args)=>reply(args.requestId,{...cap,queryFeature:false}),
  async(_cmd,args)=>reply(args.requestId,{...cap,instanceId:"not-opaque-hex"}),
  async(_cmd,args)=>reply(args.requestId,{...cap,capabilityId:"B".repeat(64)}),
  async(_cmd,args)=>({...reply(args.requestId),extra:"bad"}),
  async(_cmd,args)=>({status:"unsupported",requestId:args.requestId}),
  async()=>({status:"rejected",code:"invalid_request_id"}),
  async()=>{throw Error("private path");},
  async()=>new Proxy({}, {ownKeys(){throw Error("invalid proxy");}}),
 ];
 for(const handler of handlers)assert.equal(await queryNativeV2ProbeCapabilityWithContext(ctx(handler)),null);
});
test("deadline/abort ignore late replies and never grant capability or retry",async()=>{
 let calls=0,resolve;
 const context=ctx(async(_command,{requestId})=>{calls++;return new Promise(yes=>{resolve=()=>yes(reply(requestId));});});
 const result=await queryNativeV2ProbeCapabilityWithContext(context,{timeoutMs:5});
 assert.equal(result,null);resolve();assert.equal(calls,1);
 const controller=new AbortController();
 const pending=queryNativeV2ProbeCapabilityWithContext(context,{signal:controller.signal});controller.abort();
 assert.equal(await pending,null);resolve();assert.equal(calls,2);
 assert.equal(await queryNativeV2ProbeCapabilityWithContext(context,{signal:controller.signal}),null);assert.equal(calls,2);
});

test("context replacement during native read cannot issue a capability",async()=>{
 let release;
 const context=ctx(async(_command,{requestId})=>new Promise(resolve=>{release=()=>resolve(reply(requestId));}));
 const pending=queryNativeV2ProbeCapabilityWithContext(context);
 context.href=root+"#replacement";
 release();
 assert.equal(await pending,null);
});
