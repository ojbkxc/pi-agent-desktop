import assert from "node:assert/strict";
import test from "node:test";
import {createOwnedPromptTrap,createOwnedInstalledPromptTrap,installedFixtureTitle,installedFixtureReply,fixturePrompt,fixtureReply} from "./owned-sdk-loopback-fixture.mjs";
import {stream} from "../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
test("actual pinned SDK consumes one fixed synthetic loopback stream and stop usage",async t=>{
 const trap=await createOwnedPromptTrap();t.after(()=>trap.close());trap.arm();
 const model={id:"plain",name:"Fixture",api:"openai-completions",provider:"synthetic",baseUrl:trap.url,reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:1024};
 const events=[];
 for await(const e of stream(model,{messages:[{role:"user",content:[{type:"text",text:fixturePrompt}],timestamp:1}]},{apiKey:"synthetic-not-a-real-key",signal:AbortSignal.timeout(5000)}))events.push(e);
 assert.deepEqual(events.map(e=>e.type),["start","text_start","text_delta","text_delta","text_end","done"]);
 const deltas=events.filter(e=>e.type==="text_delta");
 assert.equal(deltas.map(e=>e.delta).join(""),fixtureReply);
 const done=events.at(-1);assert.equal(done.reason,"stop");assert.equal(done.message?.usage.input,11);assert.equal(done.message?.usage.output,3);assert.equal(done.message?.usage.totalTokens,14);
 assert.deepEqual(trap.counts(),{connections:1,requests:1,accepted:1,invalid:0,finished:1});
});
test("unarmed, wrong body and repeated calls are denied by the local fixture",async t=>{
 const input={model:"plain",stream:true,messages:[{role:"user",content:fixturePrompt}]},send=(trap,body=input)=>fetch(trap.url+"/chat/completions",{method:"POST",headers:{"authorization":"Bearer synthetic-not-a-real-key","content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
 const unarmed=await createOwnedPromptTrap();t.after(()=>unarmed.close());const refused=await send(unarmed);assert.equal(refused.status,400);await refused.text();assert.equal(unarmed.counts().invalid,1);assert.throws(()=>unarmed.arm(),/trap-state/);
 const wrong=await createOwnedPromptTrap();t.after(()=>wrong.close());wrong.arm();const bad=await send(wrong,{...input,model:"other"});assert.equal(bad.status,400);await bad.text();assert.equal(wrong.counts().accepted,0);
 const twice=await createOwnedPromptTrap();t.after(()=>twice.close());twice.arm();const ok=await send(twice);assert.equal(ok.status,200);await ok.text();const duplicate=await send(twice);assert.equal(duplicate.status,400);await duplicate.text();assert.equal(twice.counts().accepted,1);assert.equal(twice.counts().invalid,1);
});

const installedBody={model:"plain",stream:true,messages:[{role:"user",content:installedFixtureTitle},{role:"assistant",content:installedFixtureReply},{role:"user",content:fixturePrompt}]};
const sendInstalled=(trap,input)=>fetch(trap.url+"/chat/completions",{method:"POST",headers:{authorization:"Bearer synthetic-not-a-real-key","content-type":"application/json"},body:JSON.stringify(input),signal:AbortSignal.timeout(5000)});
test("actual fixed installed-history trap accepts exactly one request and rejects replay",async t=>{
 const trap=await createOwnedInstalledPromptTrap();t.after(()=>trap.close());trap.arm();
 const res=await sendInstalled(trap,installedBody);assert.equal(res.status,200);assert.match(await res.text(),/\[DONE\]/);assert.deepEqual(trap.counts(),{connections:1,requests:1,accepted:1,invalid:0,finished:1});
 const duplicate=await sendInstalled(trap,installedBody);assert.equal(duplicate.status,400);await duplicate.text();assert.equal(trap.counts().accepted,1);assert.equal(trap.counts().invalid,1);
});
test("actual installed-history trap rejects missing, reordered, extra history and tools",async()=>{
 for(const input of [{...installedBody,messages:installedBody.messages.slice(1)},{...installedBody,messages:[installedBody.messages[1],installedBody.messages[0],installedBody.messages[2]]},{...installedBody,messages:[...installedBody.messages,{role:"user",content:fixturePrompt}]},{...installedBody,tools:[{type:"function"}]}]){
  const trap=await createOwnedInstalledPromptTrap();try{trap.arm();const res=await sendInstalled(trap,input);assert.equal(res.status,400);await res.text();assert.equal(trap.counts().accepted,0);}finally{await trap.close();}
 }
});
test("actual pinned SDK sends the fixed installed history and exact new turn once",async t=>{
 const trap=await createOwnedInstalledPromptTrap();t.after(()=>trap.close());trap.arm();
 const model={id:"plain",name:"Fixture",api:"openai-completions",provider:"synthetic",baseUrl:trap.url,reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:1024};
 const messages=[
   {role:"user",content:installedFixtureTitle,timestamp:1},
   {role:"assistant",content:[{type:"text",text:installedFixtureReply}],api:"openai-completions",model:"plain",provider:"synthetic",usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",timestamp:2},
   {role:"user",content:fixturePrompt,timestamp:3}
 ];
 const events=[];
 for await(const e of stream(model,{messages},{apiKey:"synthetic-not-a-real-key",signal:AbortSignal.timeout(5000)}))events.push(e);
 assert.deepEqual(events.map(e=>e.type),["start","text_start","text_delta","text_delta","text_end","done"]);
 assert.equal(events.at(-1).message?.usage.totalTokens,14);
 assert.deepEqual(trap.counts(),{connections:1,requests:1,accepted:1,invalid:0,finished:1});
});
