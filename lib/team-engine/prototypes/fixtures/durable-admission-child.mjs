/** Offline fixture worker: never imports or runs a real team/host. */
import {createJiti} from "jiti";
import {appendFile,mkdir} from "node:fs/promises";
import {join} from "node:path";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {DurableAdmissionPrototype}=await jiti.import("../durable-admission.ts");
const [directory,identityJson,command,argsJson]=process.argv.slice(2);
const id=JSON.parse(identityJson),args=JSON.parse(argsJson);
const hold=async phase=>{
  const release=new Promise(resolve=>process.once("message",resolve));
  process.send({ok:true,phase});
  await release;
};
const hooks=command==="hold-owner"?{afterOwnerCommit:()=>hold("owner-durable")}:
  command==="hold-begin-commit"?{afterJournalCommit:()=>hold("begin-durable")}:undefined;
const admission=new DurableAdmissionPrototype(directory,id,args.lockTimeout??1000,hooks);
try{
  let result;
  switch(command){
    case "hold-owner":result=await admission.inspect();break;
    case "hold-begin-commit":result=await admission.begin(args.token);break;
    case "recover":result=await admission.recoverAbandonedLock(args.review);break;
    case "reserve":result=await admission.reserve(args.operationId,args.epoch,args.workerTarget);break;
    case "begin":result=await admission.begin(args.token);break;
    case "begin-hold": {
      await admission.begin(args.token);
      // Synthetic external-effect evidence (one line, no host/network).
      await appendFile(join(directory,"fixture-effects.jsonl"),JSON.stringify({operationId:args.token.operationId})+"\n");
      const receipt=new Promise(resolve=>process.once("message",resolve));
      process.send({ok:true,phase:"started"});
      const choice=await receipt;
      await admission.finish(args.token,choice==="confirmed"?{status:"confirmed",receiptId:"fixture-receipt"}:{status:"uncertain"});
      result={finished:true};break;
    }
    case "close":result=await admission.close(args.epoch);break;
    case "drain":result=await admission.drain(args.epoch,args.timeout);break;
    case "reopen":result=await admission.reopen(args.epoch);break;
    case "abandon-lock": {
      await mkdir(join(directory,"durable-admission.prototype.v1.json.lock"));
      process.send({ok:true,phase:"lock-held"});
      await new Promise(resolve=>process.once("message",resolve));
      break;
    }
    default:throw Error("Unexpected operation");
  }
  process.send({ok:true,result});
}catch(error){process.send({ok:false,code:error.code??"other",message:error.message});}
finally{process.disconnect();}
