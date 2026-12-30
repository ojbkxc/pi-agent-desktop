// Exact pinned dormant source inventory, not an executable graph or authority.
import {proveOwnedSdkResourcePrerequisites} from "./owned-sdk-resource-prerequisites.mjs";
import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {PINNED_CORE_SHA256} from "./fixtures/pinned-owned-native-queue-core-overlay.mjs";
import {PINNED_AGENT_SESSION_SHA256} from "./fixtures/pinned-owned-queue-sdk-overlay.mjs";
const prefix="resources/server/node_modules/";
const coding="@earendil-works/pi-coding-agent",core="@earendil-works/pi-agent-core",ai="@earendil-works/pi-ai";
const pinned=Object.freeze([
 [coding+"/package.json","ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f","sdk-bundle-entry-rewrite"],
 [coding+"/dist/index.js","f3613e52d6c59b3dab0cce11218b30c2a798596bb118f223e50aa7525d857d32",null],
 [coding+"/dist/core/sdk.js","3a7c93000e0f84b4e6c8460dfdc3aab0f823bd6490cc1cf36183e5677feffb18",null],
 [coding+"/dist/core/agent-session.js",PINNED_AGENT_SESSION_SHA256,null],
 [coding+"/dist/core/agent-session-services.js","da0600af052473518c210f548e6aa3cbb5d193f6f9f7ca5660970b498039dc3b",null],
 [core+"/package.json","13fc71961c20a84ad75465f1accd007dbbf02465018bce87e5abb12e0f261116",null],
 [core+"/dist/index.js","40cb358d7f05594e9b67845a78ae50ad05e8375f0cfa8cee8a74801556c09afd",null],
 [core+"/dist/agent.js",PINNED_CORE_SHA256,null],
 [ai+"/package.json","16c94908ebbea894905ce77a44ed8883ec45ca698200627a278342efc774c900",null],
 [ai+"/dist/index.js","dae2e8973404eab96233f9c36a99f0981fbb14205f07fec1b0bcbc84f476fffe",null],
 [ai+"/dist/compat.js","48d3b296abed435ee3ae1f3de5ed1b98c1459cb4cfbccffd5e97c626e77c3337",null],
]);
const digest=x=>createHash("sha256").update(x).digest("hex");
const valid=o=>o&&Number.isSafeInteger(o.bytes)&&o.bytes>0&&/^[a-f0-9]{64}$/.test(o.sha256);
export function proveOwnedSdkSourcePrerequisites(rows,lock){
 if(!Array.isArray(rows)||!lock?.packages||[coding,core,ai].some(name=>lock.packages["node_modules/"+name]?.version!=="1.10.0"))throw Error("owned-sdk-source-lock");
 const map=new Map();for(const row of rows){if(map.has(row.path))throw Error("owned-sdk-source-duplicate");map.set(row.path,row);}
 const directPins=pinned.map(([rel,sha256,transform])=>{
  const row=map.get(prefix+rel);
  if(!row||row.sourcePath!=="node_modules/"+rel||row.transform!==transform||!valid(row.original)||!valid(row.staged)||row.original.sha256!==sha256||(transform===null&&!isDeepStrictEqual(row.original,row.staged)))throw Error("owned-sdk-source-pin: "+rel);
  return {path:rel,sha256,bytes:row.original.bytes};
 });
 const rawPrefix=prefix+coding+"/";
 const dist=rows.filter(r=>r.path.startsWith(rawPrefix+"dist/")).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 const raw=dist.filter(r=>!r.path.startsWith(rawPrefix+"dist/bundle/"));
 if(dist.some(r=>r.transform!==null||!valid(r.original)||!isDeepStrictEqual(r.original,r.staged)||r.sourcePath!==r.path.slice("resources/server/".length)))throw Error("owned-sdk-source-raw-inventory");
 const inventory=r=>({path:r.path.slice(rawPrefix.length),bytes:r.original.bytes,sha256:r.original.sha256});
 const rawInventory=raw.map(inventory),distInventory=dist.map(inventory);
 const distBytes=distInventory.reduce((n,r)=>n+r.bytes,0),distInventorySha256=digest(JSON.stringify(distInventory));
 const rawBytes=rawInventory.reduce((n,r)=>n+r.bytes,0),rawInventorySha256=digest(JSON.stringify(rawInventory));
 // Exact distribution source, independently measured from installed lock.
 if(raw.length!==1077||rawBytes!==10204552||rawInventorySha256!=="b96591e37b1cdeb1cb8d35acb992815a4e6eee619dbb9861c2066246375d87d7")throw Error("owned-sdk-source-raw-pin");
 if(dist.length!==1170||distBytes!==20474945||distInventorySha256!=="6493599d44ee4ebe24da2952c4ec834573e6410ebfc3794985e01b01f6e2c6b8")throw Error("owned-sdk-source-dist-pin");
 return {schemaVersion:1,scope:"owned-sdk-unbundled-source-prerequisites-not-executable",sdkVersion:"1.10.0",defaultEntry:"compatible-bundle",directPins,rawFiles:raw.length,rawBytes,rawInventorySha256,distFiles:dist.length,distBytes,distInventorySha256,resources:proveOwnedSdkResourcePrerequisites(rows,lock),ownedSdkExecutionVerified:false,productionExecutionAuthorized:false};
}
