/** Offline process fixture. A synthetic host handoff is held before receipt. */
import {createJiti} from "jiti";
import {open} from "node:fs/promises";
import {join} from "node:path";
const [root,team,member,sessionId]=process.argv.slice(2);
process.env.PI_TEAM_DIR=root;
process.env.PI_TEAM_HUMAN_PRIORITY="1";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {TeamBus}=await jiti.import("../teamBus.ts");
const entry={name:member,sessionId,status:"idle",generation:1,updatedAt:1};
const held=Promise.withResolvers();
const host={wake:async req=>{
  const marker=await open(join(root,"fixture-wake-effects.jsonl"),"a",0o600);
  try{await marker.writeFile(JSON.stringify({sessionId:req.sessionId})+"\n");await marker.sync();}
  finally{await marker.close();}
  process.send({phase:"host-wake-admitted",sessionId:req.sessionId});
  return held.promise;
}};
const bus=new TeamBus({host:()=>host,lifecycle:()=>({get:async()=>entry,ensureLive:async()=>{throw Error("unexpected revive");},markIdle:async()=>{}}),
  teamName:()=>team,self:()=>"human",members:async()=>[member]});
try{
  await bus.send({from:"human",to:member,body:"fixture uncertain crash"});
  process.send({phase:"unexpected-completion"});
}catch(error){process.send({phase:"failed",message:error.message});}
finally{bus.dispose();process.disconnect();}
