/** Immutable admission and separate acknowledgement receipt. Crash after
 * admission or an uncertain effect leaves no confirmed record; it never
 * permits replay. Receipt is published only after complete synced temp write.
 * The scope callback fences original directory, plan and worker identity;
 * this is not a cross-process transaction with the external host/mailbox. */
import {createHash,randomUUID} from "node:crypto";
import {open,readFile,rename,lstat,unlink} from "node:fs/promises";
import {join} from "node:path";
import type {AssignmentScopeRecord} from "./agent-teams-assignments";
import {decodeDirectMessageSettlement,type DirectMessageRequest,type DirectMessageSettlement} from "./team-contract/direct-message-receipt";
const digest=(text:string)=>createHash("sha256").update(text).digest("hex");
export function directMessageAdmissionName(request:Pick<DirectMessageRequest,"identity"|"clientRequestId">){
  return "desktop-message-"+digest(JSON.stringify([request.identity.incarnationId,request.clientRequestId]))+".json";
}
export function directMessageReceiptName(request:Pick<DirectMessageRequest,"identity"|"clientRequestId">){
  return directMessageAdmissionName(request).replace(/\.json$/,".receipt.json");
}
export function directMessageAdmissionDigest(text:string){return digest(text);}
export async function admitDirectMessage(teamDir:string,request:DirectMessageRequest,scope:AssignmentScopeRecord,assertCurrent:()=>Promise<void>){
  const admittedAt=Date.now();
  const marker=join(teamDir,directMessageAdmissionName(request));
  await assertCurrent();
  const directory=await lstat(teamDir,{bigint:true});
  if(!directory.isDirectory()||directory.isSymbolicLink())throw Error("Message team directory unavailable");
  const directoryIdentity=`${directory.dev}:${directory.ino}`;
  const text=JSON.stringify({version:2,...request,scope,admittedAt,directoryIdentity})+"\n";
  await assertCurrent();
  const handle=await open(marker,"wx",0o600);
  try{await handle.writeFile(text,"utf8");await handle.sync();}
  finally{await handle.close();}
  await assertCurrent();
  return {
    async settle(value:Omit<DirectMessageSettlement,"recordedAt">,assertReceipt:()=>Promise<void>){
      const receipt=decodeDirectMessageSettlement({...value,recordedAt:Date.now()},request.mode);
      if(!receipt||receipt.recordedAt<admittedAt)throw Error("Invalid direct-message acknowledgement");
      const final=join(teamDir,directMessageReceiptName(request));
      const temp=final+"."+randomUUID()+".tmp";
      const verify=async()=>{
        await assertReceipt();
        const currentDir=await lstat(teamDir,{bigint:true});
        if(!currentDir.isDirectory()||currentDir.isSymbolicLink()||`${currentDir.dev}:${currentDir.ino}`!==directoryIdentity)throw Error("Message team directory changed");
        const stat=await lstat(marker);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==Buffer.byteLength(text)||await readFile(marker,"utf8")!==text)throw Error("Message admission changed");
        await assertReceipt();
      };
      try{
        await verify();
        const file=await open(temp,"wx",0o600);
        try{await file.writeFile(JSON.stringify({version:1,admissionDigest:digest(text),...request,receipt})+"\n","utf8");await file.sync();}
        finally{await file.close();}
        await verify();
        try{await lstat(final);throw Error("Existing message receipt");}
        catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
        await verify();
        // Unique admission owns this immutable publication. A failure or
        // crash before rename leaves only the pending intent, never replay.
        await rename(temp,final);
        await verify();
      }finally{await unlink(temp).catch(()=>undefined);}
      return receipt;
    },
  };
}
