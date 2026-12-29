// Explicitly invoked synthetic microbenchmark; no server, host, or network.
import {mkdtemp,mkdir,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {DurableAdmissionPrototype}=await jiti.import("./durable-admission.ts");
const root=await mkdtemp(join(tmpdir(),"admission-bench-"));
const percentile=(values,p)=>[...values].sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*p)-1)];
async function lane(name,n){
  const dir=join(root,name);await mkdir(dir);
  const admission=new DurableAdmissionPrototype(dir,{teamId:name,incarnationId:"fixture"},5000);
  await admission.initialize();
  const times=[];
  for(let i=0;i<n;i++){
    const start=performance.now();
    const token=await admission.reserve("op-"+i,1);
    await admission.begin(token);
    await admission.finish(token,{status:"confirmed",receiptId:"fixture-"+i});
    times.push(performance.now()-start);
  }
  return times;
}
function report(label,times,elapsed){
  console.log(JSON.stringify({label,samples:times.length,elapsedMs:Math.round(elapsed),opPerSec:Number((times.length*1000/elapsed).toFixed(1)),
    p50Ms:Number(percentile(times,.5).toFixed(2)),p95Ms:Number(percentile(times,.95).toFixed(2))}));
}
try{
  let start=performance.now();
  const one=await lane("serial",40);report("one-team-serial",one,performance.now()-start);
  start=performance.now();
  const four=(await Promise.all(Array.from({length:4},(_,i)=>lane("parallel-"+i,10)))).flat();
  report("four-independent-teams",four,performance.now()-start);
}finally{await rm(root,{recursive:true,force:true});}
