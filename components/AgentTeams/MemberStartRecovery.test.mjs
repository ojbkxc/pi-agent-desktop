import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { readFile } from "node:fs/promises";
const jiti=createJiti(import.meta.url,{jsx:{runtime:"automatic"},tsconfigPaths:true});
const React=await jiti.import("react"),{renderToStaticMarkup}=await jiti.import("react-dom/server");
const {I18nProvider}=await jiti.import("@/hooks/useI18n");
const {MemberStartRecovery}=await jiti.import("./MemberStartRecovery.tsx");
const render=(props)=>renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:"en"},React.createElement(MemberStartRecovery,{onCheck(){},disabled:false,...props})));
const candidate={name:"Held",memberId:"member-a",admittedAt:1700000000000,status:"blocked",reasonCode:"host_proof_unavailable",receipt:{sessionId:"session-a",executionId:"execution-a",observedAt:1700000001000},registration:{sessionId:"session-a",executionId:"execution-a",generation:1,status:"running"}};

test("durable receipt and registration are legible but never shown as a confirmed running member or mutation affordance",()=>{
 const html=render({status:"ready",rows:[{candidate,observed:true}]});
 assert.match(html,/Start blocked/);assert.match(html,/member-a/);assert.match(html,/session-a/);assert.match(html,/execution-a/);
 assert.match(html,/Registration session ID \(not a start receipt\)/);assert.match(html,/live host ownership has not been verified/);
 assert.equal((html.match(/<button/g)||[]).length,1);assert.match(html,/Check start evidence/);assert.doesNotMatch(html,/Unlock|Retry start|Start member</);
});
test("an unavailable read preserves stale evidence; an empty read never claims local starts are released",()=>{
 const html=render({status:"unavailable",rows:[{candidate,observed:false}]});
 assert.match(html,/Last known evidence/);assert.match(html,/Previously held names remain blocked/);assert.match(html,/member-a/);
 assert.match(render({status:"ready",rows:[]}),/Local holds are unchanged/);
});
test("readback is only read-only and precedes explicit member mutation; local holds cannot be cleared by an inventory read",async()=>{
 const component=await readFile(new URL("./MemberStartRecovery.tsx",import.meta.url),"utf8");
 const dispatch=await readFile(new URL("./DispatchPanel.tsx",import.meta.url),"utf8");
 assert.match(component,/fetch\(startRecoveryUrl\(visit\), \{ cache: "no-store", signal: controller.signal \}\)/);assert.doesNotMatch(component,/method:\s*"POST"|confirmMemberStarts|setInterval/);
 const start=dispatch.indexOf("const submitMembers =");const submit=dispatch.slice(start,dispatch.indexOf("const candidates =",start));
 assert.ok(submit.indexOf("await checkStartRecovery()")<submit.indexOf('method: "POST"'));assert.match(submit,/if \(!recovery \|\| !runtimeCurrent\(\)/);
});

test("exact host observation adds read-only execution evidence but never unlocks the pending start",()=>{
 const observed={...candidate,reasonCode:"host_observation_confirmed",hostObservation:{sessionId:"session-a",executionId:"execution-a",status:"running"}};
 const html=render({status:"ready",rows:[{candidate:observed,observed:true}]});
 assert.match(html,/exact active host execution was observed/);assert.match(html,/Observed host state \(read-only\)/);assert.match(html,/Start blocked/);assert.equal((html.match(/<button/g)||[]).length,1);
});
