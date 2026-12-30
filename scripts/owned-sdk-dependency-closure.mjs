/** Lock-only nearest-package proof for the dormant unbundled SDK graph.
 * This is package/source inventory, not a promise of future dynamic execution. */
import {posix} from "node:path";
import {createHash} from "node:crypto";
const prefix="resources/server/node_modules/",sha=/^[a-f0-9]{64}$/,cmp=(a,b)=>a<b?-1:a>b?1:0;
const digest=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const namePattern=/^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/;
function nearest(from,name,table){
 if(!namePattern.test(name))throw Error("owned-dependency-name");
 let d=from;
 for(;;){const key=(d?d+"/":"")+"node_modules/"+name;if(table(key))return key;if(!d)return null;d=posix.dirname(d);if(d===".")d="";}
}
export function proveOwnedSdkDependencyClosure(packages,files,lock){
 const seeds=Object.keys(lock?.packages?.[""]?.dependencies??{}).filter(n=>n.startsWith("@earendil-works/")).sort(cmp);
 if(!Array.isArray(packages)||!Array.isArray(files)||!seeds.includes("@earendil-works/pi-coding-agent")||!seeds.includes("@earendil-works/pi-ai"))throw Error("owned-dependency-roots");
 const available=new Map();
 for(const p of packages){
  if(typeof p?.path!=="string"||typeof p.sourcePath!=="string"||!p.sourcePath.startsWith("node_modules/"))throw Error("owned-dependency-package");
  if(p.path!==p.sourcePath.slice("node_modules/".length))continue;
  if(available.has(p.sourcePath)||!lock.packages[p.sourcePath]||lock.packages[p.sourcePath].version!==p.version)throw Error("owned-dependency-package");
  available.set(p.sourcePath,p);
 }
 const queue=seeds.map(name=>({from:"",name,required:true})),visited=new Set(),edges=[];
 for(let i=0;i<queue.length;i++){
  if(i>20000)throw Error("owned-dependency-bound");
  const {from,name,required}=queue[i],expected=nearest(from,name,k=>Object.hasOwn(lock.packages,k)),actual=nearest(from,name,k=>available.has(k));
  if((actual!==expected&&(actual!==null||required))||(required&&!actual))throw Error("owned-dependency-identity");
  edges.push({from,name,required,selected:actual,locked:expected});
  if(!actual||visited.has(actual))continue;
  if(actual.includes("/node_modules/@earendil-works/"))throw Error("owned-dependency-nested-pi");
  visited.add(actual);
  const p=lock.packages[actual],deps=p.dependencies??{},opt=p.optionalDependencies??{},peers=p.peerDependencies??{};
  for(const n of Object.keys(deps).sort(cmp))if(!Object.hasOwn(opt,n))queue.push({from:actual,name:n,required:true});
  for(const n of Object.keys(opt).sort(cmp))queue.push({from:actual,name:n,required:false});
  for(const n of Object.keys(peers).sort(cmp))queue.push({from:actual,name:n,required:!p.peerDependenciesMeta?.[n]?.optional});
 }
 const roots=[...visited].sort(cmp),owners=packages.map(p=>p.path).sort((a,b)=>b.length-a.length||cmp(a,b));
 const rows=[],seen=new Set(),manifests=new Set();
 for(const row of files){
  if(!row.path.startsWith(prefix))continue;
  const rel=row.path.slice(prefix.length),owner=owners.find(p=>rel.startsWith(p+"/")),key=owner?"node_modules/"+owner:null;
  if(!visited.has(key))continue;
  if(seen.has(row.path)||row.sourcePath!==key+"/"+rel.slice(owner.length+1)||!Number.isSafeInteger(row.original?.bytes)||row.original.bytes<0||!sha.test(row.original.sha256))throw Error("owned-dependency-file");
  seen.add(row.path);if(rel===owner+"/package.json")manifests.add(key);
  rows.push({path:row.sourcePath,bytes:row.original.bytes,sha256:row.original.sha256});
 }
 if(roots.some(k=>!manifests.has(k)))throw Error("owned-dependency-manifest");
 rows.sort((a,b)=>cmp(a.path,b.path));
 const absentOptional=edges.filter(e=>!e.required&&!e.selected).map(e=>({from:e.from,name:e.name,locked:e.locked}));
 return {schemaVersion:1,scope:"locked-owned-sdk-package-closure-not-execution",roots:seeds,packages:roots.length,files:rows.length,bytes:rows.reduce((n,r)=>n+r.bytes,0),packageInventorySha256:digest(roots.map(path=>({path,version:lock.packages[path].version}))),edgeInventorySha256:digest(edges),sourceInventorySha256:digest(rows),absentOptional,missingRequired:0,completeFutureDynamicClosure:false,productionExecutionAuthorized:false};
}
