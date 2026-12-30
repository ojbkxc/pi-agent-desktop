// Test-only disposable loader; no production SDK import or shared dependency mutation.
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {AgentSession as OriginalAgentSession} from '@earendil-works/pi-coding-agent';
import {patchOwnedQueueSdk,PINNED_AGENT_SESSION_SHA256,OVERLAY_AGENT_SESSION_SHA256} from './pinned-owned-queue-sdk-overlay.mjs';
const pkg=fileURLToPath(new URL('../../node_modules/@earendil-works/pi-coding-agent/',import.meta.url));const agentPath=join(pkg,'dist/core/agent-session.js'),sdkPath=join(pkg,'dist/core/sdk.js');
const sha=s=>createHash('sha256').update(s).digest('hex');
const SDK_SHA='3a7c93000e0f84b4e6c8460dfdc3aab0f823bd6490cc1cf36183e5677feffb18',PKG_SHA='ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f';
export async function source(){const [a,s,p]=await Promise.all([readFile(agentPath,'utf8'),readFile(sdkPath,'utf8'),readFile(join(pkg,'package.json'),'utf8')]);assert.equal(sha(a),PINNED_AGENT_SESSION_SHA256);assert.equal(sha(s),SDK_SHA);assert.equal(sha(p),PKG_SHA);assert.equal(JSON.parse(p).version,'1.10.0');assert.equal(JSON.parse(p).license,'MIT');const core=fileURLToPath(new URL('../../node_modules/@earendil-works/pi-agent-core/dist/agent.js',import.meta.url));assert.equal(sha(await readFile(core)),'f45ae001e2b14fced8ae151f0a00303b5fbdb5fc4b25418d45de6a5546f48a8c');return{a,s};}
function rewire(content,origin,ownedAgent){return content.replace(/from "([^"]+)"/g,(_,id)=>'from '+JSON.stringify(id==='./agent-session.js'&&ownedAgent?ownedAgent:id.startsWith('.')?pathToFileURL(resolve(dirname(origin),id)).href:import.meta.resolve(id)));}
export async function overlay(t){const {a,s}=await source();const folder=await mkdtemp(join(tmpdir(),'pixh-owned-sdk-queue-'));t.after(async()=>{await rm(folder,{recursive:true,force:true});await source();});const ownedAgent=join(folder,'agent-session.mjs'),ownedSdk=join(folder,'sdk.mjs');const patched=patchOwnedQueueSdk(a);assert.equal(sha(patched),OVERLAY_AGENT_SESSION_SHA256);await writeFile(ownedAgent,rewire(patched,agentPath),{mode:0o600,flag:'wx'});await writeFile(ownedSdk,rewire(s,sdkPath,'./agent-session.mjs'),{mode:0o600,flag:'wx'});await writeFile(join(folder,'LICENSE.reference'),await readFile(new URL('./pinned-owned-queue-sdk-overlay.NOTICE',import.meta.url)),{mode:0o600,flag:'wx'});
 const {AgentSession}=await import(pathToFileURL(ownedAgent).href);const {createAgentSession}=await import(pathToFileURL(ownedSdk).href);assert.notEqual(AgentSession,OriginalAgentSession);return{createAgentSession,AgentSession};}

// Opt-in fixture only. Materialize exact deterministic owned bytes and link a separate private copy.
import {Agent as OriginalAgent} from '@earendil-works/pi-agent-core';
import {buildPrivateOwnedSdkArtifact,importPrivateOwnedSdkArtifact} from './private-owned-sdk-artifact.mjs';
export async function overlayNativeCapture(t){
 const options={optIn:'fixed-synthetic-fixture'};
 const token=await buildPrivateOwnedSdkArtifact(t,options);
 const owned=await importPrivateOwnedSdkArtifact(t,token,options);
 assert.notEqual(owned.Agent,OriginalAgent);assert.notEqual(owned.AgentSession,OriginalAgentSession);
 t.after(source);
 return owned;
}
