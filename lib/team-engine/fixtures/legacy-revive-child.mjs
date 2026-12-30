/** Isolated offline process fixture. Never calls a model or real host. */
import {createJiti} from "jiti";
import {open} from "node:fs/promises";
import {join} from "node:path";
const [root,team]=process.argv.slice(2);
process.env.PI_TEAM_DIR=root;
process.env.PI_TEAM_IDLE_TTL_MS="0";
process.env.PI_TEAM_PERSIST_LIFECYCLE="1";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {TeamLifecycle}=await jiti.import("../teamLifecycle.ts");
const held=Promise.withResolvers();
// An unresolved promise alone cannot keep Node alive after IPC send drains.
// Hold the admitted host effect until SIGKILL, with a bounded failure path if the parent disappears.
let admittedHold;
const host={revive:async request=>{
  const handle=await open(join(root,"fixture-effects.jsonl"),"a",0o600);
  try{await handle.writeFile(JSON.stringify({name:request.name,sessionId:request.sessionId})+"\n");await handle.sync();}
  finally{await handle.close();}
  admittedHold=setTimeout(()=>held.reject(Error("fixture host effect hold timed out")),25_000);
  process.send({phase:"effect-admitted",sessionId:request.sessionId});
  return held.promise;
}};
const lifecycle=new TeamLifecycle(team,host);
try{
  await lifecycle.ensureLive("worker");
  process.send({phase:"unexpected-completion"});
}catch(error){process.send({phase:"failed",code:error.code,message:error.message});}
finally{clearTimeout(admittedHold);lifecycle.dispose();if(process.connected)process.disconnect();}
