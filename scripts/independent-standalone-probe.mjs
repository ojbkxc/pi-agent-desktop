/** Fixed loopback only standalone development probe, shared by producer
 * and byte-readback runner. No real models, user state or release feeds. */
import { createHash,randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdir,readFile,readdir,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { independentEnvironment,prepareIndependentStorage } from "./independent-dev.mjs";
import { parseOwnedClosureEvidence } from "./independent-owned-closure-evidence.mjs";
import { createOwnedPromptTrap } from "./owned-sdk-loopback-fixture.mjs";
import { verifyActualOwnedPrompt,verifyOwnedPromptTranscript,verifyTrapCounts } from "./owned-sdk-app-prompt-proof.mjs";
import { verifyActualOwnedPromptRestart,verifyOwnedRestartRetained } from "./owned-sdk-app-restart-proof.mjs";
const project=fileURLToPath(new URL("../",import.meta.url));

async function verifyServedAsset(port,asset,token){
  if(!["static","public"].includes(asset.kind)||typeof asset.url!=="string"||!asset.url.startsWith("/")||asset.url.startsWith("//")||asset.url.includes("?")||asset.url.includes("#")||
    !Number.isSafeInteger(asset.bytes)||asset.bytes<1||asset.bytes>16*1024*1024||!/^[a-f0-9]{64}$/.test(asset.sha256))throw new Error("invalid fixed asset probe");
  const response=await fetch(`http://127.0.0.1:${port}${asset.url}`,{redirect:"error",signal:AbortSignal.timeout(10000),headers:{"accept-encoding":"identity","x-pi-desktop-token":token}});
  if(response.status!==200||!response.body)throw new Error("standalone asset HTTP proof rejected");
  const reader=response.body.getReader(),hash=createHash("sha256");let bytes=0;
  try{
    while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>asset.bytes)throw new Error("standalone asset byte bound");hash.update(value);}
  }finally{await reader.cancel().catch(()=>{});}
  if(bytes!==asset.bytes||hash.digest("hex")!==asset.sha256)throw new Error("standalone asset HTTP digest mismatch");
  return {kind:asset.kind,bytes,sha256:asset.sha256};
}

export function rehearsalEnvironment(env, isolated, { runtime = false, port, token, instance } = {}) {
  const result = independentEnvironment(env, isolated, { server: true });
  Object.assign(result, { NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", PI_WEB_DESKTOP_BUILD: "1", PI_WEB_DISABLE_RELAY: "1",
    PI_WEB_DISABLE_SCHEDULER: "1", PI_WEB_DISABLE_KEEPALIVE: "1", PI_WEB_DISABLE_TEAMS_FALLBACK: "1",
    NODE_OPTIONS: `--require=${JSON.stringify(join(project, "scripts/independent-standalone-network.cjs").replaceAll("\\","/"))}` });
  if (runtime) {
    // Prove compiled independent identity rather than relying on the runtime
    // marker. Isolation paths and all network/scheduler restrictions stay set.
    delete result.PI_AGENT_INDEPENDENT_DEV;
    result.PORT = String(port); result.PI_DESKTOP_API_TOKEN = token; result.PI_DESKTOP_INSTANCE_ID = instance;
  }
  return result;
}
async function vacantPort() {
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}
// Fixed synthetic startup in the actual byte-readback packaged Next server.
// No prompt, no external network, no user data, no reusable provider credentials.
async function fixtureTrap(){
  let connections=0,requests=0;
  const server=createHttpServer((_req,res)=>{requests++;res.writeHead(503);res.end();});
  server.on("connection",()=>connections++);
  await new Promise((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok);});
  return {url:`http://127.0.0.1:${server.address().port}/v1`,counts:()=>({connections,requests}),close:()=>new Promise((ok,fail)=>{server.close(e=>e?fail(e):ok());server.closeAllConnections();})};
}
async function prepareSessionStartupFixture(isolated,env,trap){
  const cwd=join(isolated,"fixed-rpc-startup-workspace");await mkdir(cwd,{mode:0o700});
  const settings=Buffer.from(JSON.stringify({defaultProvider:"synthetic",defaultModel:"default",defaultThinkingLevel:"medium",enabledModels:["synthetic/default:high"],retry:{enabled:false},compaction:{enabled:false},cacheWarming:"off"})+"\n");
  const models=Buffer.from(JSON.stringify({providers:{synthetic:{baseUrl:trap.url,api:"openai-completions",apiKey:"synthetic-not-a-real-key",models:[{id:"default",reasoning:true,thinkingLevelMap:{low:"low",medium:"medium",high:"high"},contextWindow:16384,maxTokens:1024},{id:"plain",reasoning:false,contextWindow:8192,maxTokens:1024}]}}})+"\n");
  const settingsPath=join(env.PI_CODING_AGENT_DIR,"settings.json"),modelsPath=join(env.PI_CODING_AGENT_DIR,"models.json");
  await writeFile(settingsPath,settings,{flag:"wx",mode:0o600});await writeFile(modelsPath,models,{flag:"wx",mode:0o600});
  return {cwd,settingsPath,modelsPath,settings,models,sessions:join(env.PI_CODING_AGENT_DIR,"sessions")};
}
async function boundedStartupJson(response){
  if(!response.body)throw Error("standalone-payload-app-session-missing-response");
  const reader=response.body.getReader(),chunks=[];let bytes=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>256*1024)throw Error("standalone-payload-app-session-response-bound");chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
  const body=JSON.parse(Buffer.concat(chunks));if(!body||typeof body!=="object"||Array.isArray(body))throw Error("standalone-payload-app-session-response-shape");
  if(JSON.stringify(body).includes("synthetic-not-a-real-key"))throw Error("standalone-payload-app-session-credential-exposure");
  return body;
}
async function countJsonl(root){
  let count=0,seen=0;const pending=[root];
  while(pending.length){const dir=pending.pop();for(const e of await readdir(dir,{withFileTypes:true})){if(++seen>1000||e.isSymbolicLink())throw Error("standalone-payload-app-session-inventory-invalid");if(e.isDirectory())pending.push(join(dir,e.name));else if(!e.isFile())throw Error("standalone-payload-app-session-inventory-invalid");else if(e.name.endsWith(".jsonl"))count++;}}
  return count;
}
async function verifyActualAppSessionStartup(port,token,fixture,trap,owned=false){
  const base=`http://127.0.0.1:${port}`,headers={"x-pi-desktop-token":token,"content-type":"application/json"};const ids=new Set();
  for(const item of [{request:{},id:"default",thinking:"high"},{request:{provider:"synthetic",modelId:"plain",thinkingLevel:"high"},id:"plain",thinking:"off"}]){
    const response=await fetch(base+"/api/agent/new",{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(30000),body:JSON.stringify({cwd:fixture.cwd,type:"ensure_session",toolNames:[],...item.request})});
    if(response.status!==200)throw Error("standalone-payload-app-session-start-rejected");
    const created=await boundedStartupJson(response);if(created.success!==true||created.data!==null||typeof created.sessionId!=="string"||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(created.sessionId)||ids.has(created.sessionId)||created.model?.provider!=="synthetic"||created.model?.modelId!==item.id||created.thinkingLevel!==item.thinking)throw Error("standalone-payload-app-session-projection-mismatch");
    ids.add(created.sessionId);const endpoint=base+"/api/agent/"+encodeURIComponent(created.sessionId);
    const stateResponse=await fetch(endpoint+"?systemPrompt=0",{headers,redirect:"error",signal:AbortSignal.timeout(10000)});
    if(stateResponse.status!==200)throw Error("standalone-payload-app-session-state-rejected");
    const live=await boundedStartupJson(stateResponse),state=live.state;
    if(live.running!==true||state?.ownedNativeQueueCaptureObserved!==owned||state?.sessionId!==created.sessionId||state.isRunning!==false||state.isStreaming!==false||state.isAgentRunActive!==false||state.model?.provider!=="synthetic"||state.model?.id!==item.id||state.thinkingLevel!==item.thinking||state.pendingMessageCount!==0||state.queuedMessages?.steering?.length!==0||state.queuedMessages?.followUp?.length!==0||state.queuedMessages?.pending?.length!==0)throw Error("standalone-payload-app-session-state-mismatch");
    const toolsResponse=await fetch(endpoint,{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(10000),body:JSON.stringify({type:"get_tools"})});
    if(toolsResponse.status!==200)throw Error("standalone-payload-app-session-tools-rejected");
    const tools=await boundedStartupJson(toolsResponse);if(tools.success!==true||!Array.isArray(tools.data)||tools.data.some(t=>t?.active!==false))throw Error("standalone-payload-app-session-tools-mismatch");
  }
  if(!fixture.settings.equals(await readFile(fixture.settingsPath))||!fixture.models.equals(await readFile(fixture.modelsPath))||await countJsonl(fixture.sessions)!==0)throw Error("standalone-payload-app-session-storage-mutation");
  const counts=trap.counts();if(counts.connections!==0||counts.requests!==0)throw Error("standalone-payload-app-session-provider-touched");
  return {schemaVersion:1,status:owned?"verified-real-owned-app-session-startup":"verified-real-compatible-app-session-startup",factory:owned?"owned-pinned-unbundled-sdk":"pi-compatible-packaged-sdk",freshSessions:ids.size,defaultScopePinVerified:true,explicitModelClampVerified:true,liveStateVerified:true,noActiveTools:true,providerTrapConnections:0,providerTrapRequests:0,persistedTranscripts:0,settingsUnchanged:true,modelsUnchanged:true,ownedSdkFactoryVerified:owned,productionExecutionAuthorized:false};
}

export async function runtimeProbe(standalone, isolated, options={}) {
  // The restart scope cannot be supplied by an external caller. Only the
  // successful first private prompt below can issue it after child reap.
  return runtimeProbeInternal(standalone,isolated,options);
}
async function runtimeProbeInternal(standalone, isolated, { executable=process.execPath, assetChecks=[], verifySessionStartup=false, ownedClosure=false, windowsCustody=null, ownedPromptFixture=false }={}, restart=null) {
  if(ownedPromptFixture&&(!ownedClosure||!verifySessionStartup||windowsCustody||restart))throw Error("standalone-payload-owned-prompt-options");
  if(ownedClosure&&!verifySessionStartup&&!restart)throw Error("standalone-payload-owned-probe-options");
  if(restart&&(!ownedClosure||verifySessionStartup||windowsCustody||ownedPromptFixture||assetChecks.length))throw Error("standalone-payload-owned-restart-options");
  if(windowsCustody&&(process.platform!=="win32"||ownedClosure||verifySessionStartup))throw Error("standalone-payload-windows-custody-scope");
  const port = await vacantPort(), token = randomBytes(32).toString("hex"), instance = randomBytes(32).toString("hex");
  const env = rehearsalEnvironment(process.env, isolated, { runtime: true, port, token, instance });
  if(assetChecks.length||verifySessionStartup||restart)env.PI_INDEPENDENT_STRICT_LOOPBACK="1";
  if(verifySessionStartup||restart)env.PI_OFFLINE="1";
  if(ownedClosure)env.NODE_OPTIONS+=` --require=${JSON.stringify(join(project,"scripts/independent-owned-closure.cjs"))}`;
  await prepareIndependentStorage(isolated,env);
  let trap,fixture,runtimeCleaned=false;
  const restartObserved=ownedPromptFixture?{}:null,restartClosure=ownedPromptFixture?{}:null;
  try {
  if(restart){
    ({fixture,trap}=restart);
    if(token===restart.token||instance===restart.instance)throw Error("standalone-payload-owned-restart-identity");
    await verifyOwnedRestartRetained(fixture,trap);
  }else if(verifySessionStartup){trap=ownedPromptFixture?await createOwnedPromptTrap():await fixtureTrap();fixture=await prepareSessionStartupFixture(isolated,env,trap);}
  const child = windowsCustody
    ?spawn(windowsCustody.host,["--synthetic-standalone-server",windowsCustody.root,executable,standalone],
      {cwd:windowsCustody.root,env:{...env,PIXH_NATIVE_CUSTODY_FIXTURE:"1",PIXH_WINDOWS_STANDALONE_CUSTODY:"1",PIXH_WINDOWS_STANDALONE_BUILD_ROOT:windowsCustody.checkout},
        stdio:["pipe","pipe","pipe"],windowsHide:true})
    :spawn(executable, ["server.js"], { cwd: standalone, env, stdio: ["ignore", "pipe", "pipe",...(ownedClosure?["pipe"]:[])],detached:process.platform!=="win32" });
  const observed={};let evidenceBytes=0,overflow=false,probeCompleted=false;const chunks=[];
  const closureEnded=ownedClosure?new Promise(ok=>{const stream=child.stdio[3];stream.on("data",b=>{evidenceBytes+=b.length;if(evidenceBytes>16*1024*1024)overflow=true;else chunks.push(b);});stream.once("end",()=>ok(true));stream.once("error",()=>ok(false));}):null;
  const signal=kind=>{try{if(windowsCustody&&kind==="SIGTERM"){child.stdin.end("stop\n");}else if(child.pid&&process.platform!=="win32")process.kill(-child.pid,kind);else if(child.exitCode===null&&child.signalCode===null)child.kill(kind);}catch(error){if(error?.code!=="ESRCH")throw error;} };
  // Output may contain generated synthetic instance values; never echo it.
  let custodyOutput="",custodyOverflow=false;
  if(windowsCustody){
    child.stdin.on("error",()=>{custodyOverflow=true;});
    child.stdout.on("data",b=>{if(custodyOutput.length+b.length>8192)custodyOverflow=true;else custodyOutput+=b.toString();});
  }else child.stdout.resume();
  child.stderr.resume();
  let spawnFailed=false;
  const exited = new Promise(resolve => { child.once("error", () => {spawnFailed=true;resolve(true);}); child.once(windowsCustody?"close":"exit", () => resolve(true)); });
  try {
    for (let i = 0; i < 120; i++) {
      if (spawnFailed || child.exitCode !== null || child.signalCode !== null) throw new Error("standalone server exited before identity");
      let identity;
      try { identity = await fetch(`http://127.0.0.1:${port}/api/desktop/identity`, { redirect:"error",signal: AbortSignal.timeout(1500) }); } catch { await delay(500); continue; }
      // Do not touch any other API if the probed endpoint is not our own child.
      if (identity.status !== 204 || identity.headers.get("x-pi-desktop-instance") !== instance) throw new Error("standalone identity mismatch");
      const response = await fetch(`http://127.0.0.1:${port}/api/updates?refresh=1`, { redirect:"error",headers: { "x-pi-desktop-token": token }, signal: AbortSignal.timeout(10000) });
      if (response.status !== 403 || (await response.json()).error !== "Independent development has no configured release feed") throw new Error("compiled independent update guard did not refuse");
      const served=[];
      for(const asset of assetChecks)served.push(await verifyServedAsset(port,asset,token));
      const appSessionStartup=verifySessionStartup?await verifyActualAppSessionStartup(port,token,fixture,trap,ownedClosure):undefined;
      const ownedPrompt=ownedPromptFixture?await verifyActualOwnedPrompt(port,token,fixture,trap):undefined;
      const ownedPromptRestart=restart?await verifyActualOwnedPromptRestart(port,token,fixture,trap):undefined;
      // A naturally exited/crashed child is not a successful live readback.
      if(spawnFailed||child.exitCode!==null||child.signalCode!==null)throw Error("standalone server exited before probe completion");
      probeCompleted=true;
      return { ...(ownedPrompt?{ownedPrompt,ownedPromptRestart:restartObserved,ownedPromptRestartClosure:restartClosure}:{}), ...(ownedPromptRestart?{ownedPromptRestart}:{}), ...(windowsCustody?{windowsNativeJobCustodyVerified:true}:{}), ...(ownedClosure?{ownedClosure:observed}:{}), ...(appSessionStartup?{appSessionStartup}:{}), ...(served.length?{servedAssets:served}:{}), identity: "verified-own-child", compiledIndependentUpdate: "denied-stable-feed", userData: restart?"isolated-retained-synthetic-home":"isolated-fresh-home", network: "Node non-loopback socket guard" };
    }
    throw new Error("standalone identity probe timed out");
  } finally {
    signal("SIGTERM");
    let clean = await Promise.race([exited, delay(windowsCustody?22000:5000, false)]);
    if (!clean) { signal("SIGKILL"); clean = await Promise.race([exited, delay(5000, false)]); }
    if (!clean) throw new Error("standalone probe child failed to exit");
    if(windowsCustody&&(child.exitCode!==0||child.signalCode!==null||custodyOverflow||
      !custodyOutput.split(/\r?\n/).includes("PIXH_NATIVE_STANDALONE_CUSTODY_VERIFIED")))throw new Error("standalone-payload-windows-custody-cleanup");
    if(process.platform!=="win32"&&child.pid){
      const alive=()=>{try{process.kill(-child.pid,0);return true;}catch(error){if(error?.code==="ESRCH")return false;throw error;}};
      if(alive()){signal("SIGKILL");for(let i=0;i<20&&alive();i++)await delay(50);}
      if(alive())throw new Error("standalone probe child failed to exit");
    }
    if(ownedClosure&&probeCompleted){
      if(!await Promise.race([closureEnded,delay(5000,false)])||overflow)throw Error("standalone-payload-owned-closure-evidence");
      Object.assign(observed,parseOwnedClosureEvidence(Buffer.concat(chunks),child.pid));
    }
    runtimeCleaned=true;
  }
  }finally{
    if(trap){
      try{
        if(restart){
          if(probeCompleted&&runtimeCleaned)await verifyOwnedRestartRetained(fixture,trap);
        }else if(ownedPromptFixture){
          if(probeCompleted&&runtimeCleaned){
            verifyTrapCounts(trap);
            if(!fixture?.promptCustody||await verifyOwnedPromptTranscript(fixture,fixture.promptCustody)!==fixture.promptCustody.transcriptSha256)throw Error("standalone-payload-owned-prompt-transcript-after-launch");
            // The first child/group has been reaped and audited above. Start
            // another process from the same exact clone and retained profile.
            // No fresh fixture, no second prompt/ensure/resume; the trap is
            // intentionally still armed and must keep exactly one call.
            const readback=await runtimeProbeInternal(standalone,isolated,{executable,ownedClosure:true},{fixture,trap,token,instance});
            if(readback.identity!=="verified-own-child"||!readback.ownedPromptRestart||!readback.ownedClosure)throw Error("standalone-payload-owned-restart-proof");
            Object.assign(restartObserved,readback.ownedPromptRestart,{firstChildReaped:true,secondChildReaped:true,freshInstanceVerified:true});
            Object.assign(restartClosure,readback.ownedClosure);
          }
        }else{
          const counts=trap.counts();if(counts.connections!==0||counts.requests!==0)throw Error("standalone-payload-app-session-provider-after-launch");
          if(fixture&&await countJsonl(fixture.sessions)!==0)throw Error("standalone-payload-app-session-storage-after-launch");
        }
        if(fixture&&(!fixture.settings.equals(await readFile(fixture.settingsPath))||!fixture.models.equals(await readFile(fixture.modelsPath))))throw Error("standalone-payload-app-session-storage-after-launch");
      }finally{if(!restart)await trap.close();}
    }
  }
}
