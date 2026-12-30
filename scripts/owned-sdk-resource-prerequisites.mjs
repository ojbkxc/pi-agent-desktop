// Exact pinned SDK package-root resource inventory, not execution or license clearance.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const ns='@earendil-works/',prefix='resources/server/node_modules/'+ns,cmp=(a,b)=>a<b?-1:a>b?1:0,sha=/^[a-f0-9]{64}$/;
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const ownedSdkResourcePaths=Object.freeze({
 [ns+'pi-coding-agent']:Object.freeze({files:Object.freeze(['README.md','CHANGELOG.md']),directories:Object.freeze(['docs','examples','schemas'])}),
 [ns+'pi-mcp']:Object.freeze({files:Object.freeze(['THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt']),directories:Object.freeze([])}),
 [ns+'pi-schema']:Object.freeze({files:Object.freeze(['THIRD_PARTY_NOTICES/typebox-LICENSE']),directories:Object.freeze([])})
});
const notices=Object.freeze([
 Object.freeze({path:'pi-mcp/THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt',bytes:1071,sha256:'5e13dbbc1d120fc2a03cecde7c91424ae2d7de11b63d58ded2f4431e261ee50d'}),
 Object.freeze({path:'pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE',bytes:1094,sha256:'e8a7cc256941a26ba8234f04390165243a4d42f74fd6491934140605bf7eae2d'})
]);
export const ownedSdkResourceExpectation=Object.freeze({schemaVersion:1,scope:'owned-sdk-source-resources-not-execution',sdkVersion:'1.10.0',documentationFiles:184,documentationBytes:4945359,documentationInventorySha256:'4974c7a5d79d561bbfa7352d991005c27511f03ae6c178dd49146ef0bb42ee40',noticeFiles:2,noticeBytes:2165,noticeInventorySha256:'55437af3bcd8cebf538fd96f938f9dec495c07a8117c8c8d312aa7185764ae6c',thirdPartyNotices:notices,optionalTuiNativeVerified:false,licenseClearanceVerified:false,productionExecutionAuthorized:false});
export function proveOwnedSdkResourcePrerequisites(rows,lock){
 if(!Array.isArray(rows)||Object.keys(ownedSdkResourcePaths).some(name=>lock?.packages?.['node_modules/'+name]?.version!=='1.10.0'))throw Error('owned-sdk-resource-lock');
 const doc=[],notice=[],seen=new Set();
 for(const row of rows){
  if(typeof row?.path!=='string'||!row.path.startsWith(prefix))continue;
  const rel=row.path.slice(prefix.length),slash=rel.indexOf('/'),name=ns+rel.slice(0,slash),file=rel.slice(slash+1),group=ownedSdkResourcePaths[name];
  if(!group||(!group.files.includes(file)&&!group.directories.some(d=>file.startsWith(d+'/'))))continue;
  if(seen.has(row.path)||row.sourcePath!=='node_modules/'+ns+rel||row.transform!==null||!Number.isSafeInteger(row.original?.bytes)||row.original.bytes<0||!sha.test(row.original.sha256)||!isDeepStrictEqual(row.original,row.staged)||file.split('/').some(p=>!p||p==='.'||p==='..'||p.includes('\\')||/\p{Cc}/u.test(p)))throw Error('owned-sdk-resource-provenance');
  seen.add(row.path);
  const out={path:name===ns+'pi-coding-agent'?file:rel,bytes:row.original.bytes,sha256:row.original.sha256};(name===ns+'pi-coding-agent'?doc:notice).push(out);
 }
 doc.sort((a,b)=>cmp(a.path,b.path));notice.sort((a,b)=>cmp(a.path,b.path));const sum=r=>r.reduce((n,x)=>n+x.bytes,0);
 const proof={...ownedSdkResourceExpectation,documentationFiles:doc.length,documentationBytes:sum(doc),documentationInventorySha256:digest(doc),noticeFiles:notice.length,noticeBytes:sum(notice),noticeInventorySha256:digest(notice),thirdPartyNotices:notice};
 if(!isDeepStrictEqual(proof,ownedSdkResourceExpectation))throw Error('owned-sdk-resource-inventory');return proof;
}
