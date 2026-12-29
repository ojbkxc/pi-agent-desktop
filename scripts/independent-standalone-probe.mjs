/** Fixed loopback only standalone development probe, shared by producer
 * and byte-readback runner. No real models, user state or release feeds. */
import { createHash,randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { independentEnvironment,prepareIndependentStorage } from "./independent-dev.mjs";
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
    NODE_OPTIONS: `--require=${JSON.stringify(join(project, "scripts/independent-standalone-network.cjs"))}` });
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
export async function runtimeProbe(standalone, isolated, { executable=process.execPath, assetChecks=[] }={}) {
  const port = await vacantPort(), token = randomBytes(32).toString("hex"), instance = randomBytes(32).toString("hex");
  const env = rehearsalEnvironment(process.env, isolated, { runtime: true, port, token, instance });
  if(assetChecks.length)env.PI_INDEPENDENT_STRICT_LOOPBACK="1";
  await prepareIndependentStorage(isolated,env);
  const child = spawn(executable, ["server.js"], { cwd: standalone, env, stdio: ["ignore", "pipe", "pipe"],detached:process.platform!=="win32" });
  const signal=kind=>{try{if(child.pid&&process.platform!=="win32")process.kill(-child.pid,kind);else if(child.exitCode===null&&child.signalCode===null)child.kill(kind);}catch(error){if(error?.code!=="ESRCH")throw error;} };
  // Output may contain generated synthetic instance values; never echo it.
  child.stdout.resume(); child.stderr.resume();
  let spawnFailed=false;
  const exited = new Promise(resolve => { child.once("error", () => {spawnFailed=true;resolve(true);}); child.once("exit", () => resolve(true)); });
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
      return { ...(served.length?{servedAssets:served}:{}), identity: "verified-own-child", compiledIndependentUpdate: "denied-stable-feed", userData: "isolated-fresh-home", network: "Node non-loopback socket guard" };
    }
    throw new Error("standalone identity probe timed out");
  } finally {
    signal("SIGTERM");
    let clean = await Promise.race([exited, delay(5000, false)]);
    if (!clean) { signal("SIGKILL"); clean = await Promise.race([exited, delay(5000, false)]); }
    if (!clean) throw new Error("standalone probe child failed to exit");
    if(process.platform!=="win32"&&child.pid){
      const alive=()=>{try{process.kill(-child.pid,0);return true;}catch(error){if(error?.code==="ESRCH")return false;throw error;}};
      if(alive()){signal("SIGKILL");for(let i=0;i<20&&alive();i++)await delay(50);}
      if(alive())throw new Error("standalone probe child failed to exit");
    }
  }
}
