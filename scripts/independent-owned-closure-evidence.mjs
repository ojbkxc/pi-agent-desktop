/** Parse bounded evidence from the exact reaped child process, never stdout. */
export function parseOwnedClosureEvidence(bytes,pid){
 if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>16*1024*1024||!Number.isSafeInteger(pid)||pid<1)throw Error("standalone-payload-owned-closure-evidence");
 const lines=bytes.toString("utf8").split("\n");
 if(lines.pop()!==""||lines.length>100001)throw Error("standalone-payload-owned-closure-evidence");
 const resolved=new Set(),loaded=new Set();
 for(let i=0;i<lines.length;i++){
  let row;try{row=JSON.parse(lines[i]);}catch{throw Error("standalone-payload-owned-closure-evidence");}
  if(!row||row.pid!==pid||!["started","resolve","load"].includes(row.kind))throw Error("standalone-payload-owned-closure-evidence");
  if(i===0){if(row.kind!=="started"||Object.keys(row).sort().join(",")!=="kind,pid")throw Error("standalone-payload-owned-closure-evidence");continue;}
  if(row.kind==="started"||Object.keys(row).sort().join(",")!=="kind,path,pid"||typeof row.path!=="string"||row.path.length>4096||row.path.split("/").some(p=>!p||p==="."||p===".."||/[\\\p{Cc}]/u.test(p))||row.path.includes("/@earendil-works/pi-coding-agent/dist/bundle/"))throw Error("standalone-payload-owned-closure-evidence");
  const set=row.kind==="resolve"?resolved:loaded;if(set.has(row.path))throw Error("standalone-payload-owned-closure-evidence");set.add(row.path);
 }
 if(!resolved.size||!loaded.size)throw Error("standalone-payload-owned-closure-evidence");
 return {resolved:[...resolved].sort(),loaded:[...loaded].sort(),rejected:0};
}
