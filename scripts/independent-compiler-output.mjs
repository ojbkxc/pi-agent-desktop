/** Cargo may hardlink its executable to a private build intermediate. Accept
 * only the exact compiler-emitted path inside our fresh target, and only a
 * single proven Cargo alias. The portable payload itself remains single-link. */
import {createHash} from "node:crypto";
import {constants,createReadStream} from "node:fs";
import {copyFile,lstat,mkdir,realpath,readdir,chmod} from "node:fs/promises";
import {join,normalize} from "node:path";
const bound=512*1024*1024;
const fail=code=>new Error("compiler-output-"+code);
const windows=process.platform==="win32";
const canonical=(a,b)=>windows?normalize(a).toLowerCase()===normalize(b).toLowerCase():a===b;
const hasSameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.ino!==0n;
async function ordinary(path,{file=false,missing=false,links=null}={}){
  let st;
  try{st=await lstat(path,{bigint:true});}catch(error){if(missing&&error.code==="ENOENT")return null;throw error;}
  if(!canonical(await realpath(path),path)||st.isSymbolicLink()||
    (file?(!st.isFile()||st.size<=0n||st.size>BigInt(bound)||(links!==null&&st.nlink!==BigInt(links))):!st.isDirectory())||
    (!windows&&(st.uid!==BigInt(process.getuid())||(st.mode&0o7022n)!==0n)))throw fail("ordinary");
  return st;
}
async function bytes(path,links){
  const st=await ordinary(path,{file:true,links}),h=createHash("sha256");let count=0;
  for await(const chunk of createReadStream(path,{flags:constants.O_RDONLY|(constants.O_NOFOLLOW??0)})){count+=chunk.length;if(count>bound)throw fail("bound");h.update(chunk);}
  const after=await ordinary(path,{file:true,links});
  if(!hasSameFile(st,after)||st.size!==after.size||BigInt(count)!==st.size||st.mode!==after.mode)throw fail("mutation");
  return {stat:st,receipt:{bytes:count,sha256:h.digest("hex")}};
}
async function aliases(debug,extension,stat){
  const result=[];
  async function check(file){
    const candidate=await ordinary(file,{file:true,missing:true});
    if(candidate&&hasSameFile(stat,candidate)){
      if(candidate.nlink!==2n||candidate.size!==stat.size||candidate.mode!==stat.mode)throw fail("alias");
      result.push(file);
    }
  }
  // Cargo's old deps directory and newer 1.101 build-dir layout. Never
  // traverse arbitrary subtrees or follow redirected directories.
  const deps=join(debug,"deps");
  if(await ordinary(deps,{missing:true})){
    for(const name of await readdir(deps))
      if(new RegExp("^pi_agent_desktop-[a-f0-9]{16}"+(extension?"\\.exe":"")+"$").test(name))await check(join(deps,name));
  }
  const build=join(debug,"build"),pkg=join(build,"pi-agent-desktop");
  if(await ordinary(build,{missing:true})&&await ordinary(pkg,{missing:true})){
    for(const name of await readdir(pkg)){
      if(!/^[a-f0-9]{16}$/.test(name))continue;
      const hash=join(pkg,name),out=join(hash,"out");
      if(await ordinary(hash,{missing:true})&&await ordinary(out,{missing:true}))await check(join(out,"pi_agent_desktop"+extension));
    }
  }
  return result;
}
export async function compilerOutputSource({root,targetTriple,binary}){
  if(!["x86_64-pc-windows-msvc","x86_64-apple-darwin","x86_64-unknown-linux-gnu"].includes(targetTriple))throw fail("target");
  const extension=targetTriple.endsWith("windows-msvc")?".exe":"",debug=join(root,"target",targetTriple,"debug"),expected=join(debug,"pi-agent-desktop"+extension);
  if(!canonical(binary,expected))throw fail("artifact-path");
  for(const path of [root,join(root,"target"),join(root,"target",targetTriple),debug])await ordinary(path);
  const stat=await ordinary(binary,{file:true});
  if(![1n,2n].includes(stat.nlink))throw fail("alias-count");
  const links=Number(stat.nlink),found=links===2?await aliases(debug,extension,stat):[];
  if(found.length!==links-1)throw fail("alias-scope");
  const data=await bytes(binary,links);
  if(!hasSameFile(stat,data.stat))throw fail("artifact-identity");
  if(found.length&&(await bytes(found[0],2)).receipt.sha256!==data.receipt.sha256)throw fail("alias-bytes");
  return {data,links,alias:found[0]??null};
}
export async function stageCompilerOutput(options){
  const before=await compilerOutputSource(options),folder=join(options.root,"ordinary-compiler-output");
  await mkdir(folder,{mode:0o700});
  const destination=join(folder,options.targetTriple.endsWith("windows-msvc")?"pi-agent-desktop.exe":"pi-agent-desktop");
  await copyFile(options.binary,destination,constants.COPYFILE_EXCL);
  if(!windows)await chmod(destination,0o700);
  const copied=await bytes(destination,1),after=await compilerOutputSource(options);
  if(copied.receipt.sha256!==before.data.receipt.sha256||copied.receipt.bytes!==before.data.receipt.bytes||hasSameFile(copied.stat,before.data.stat)||
    !hasSameFile(after.data.stat,before.data.stat)||after.links!==before.links||after.alias!==before.alias||after.data.receipt.sha256!==before.data.receipt.sha256)throw fail("copy-proof");
  const receipt={...copied.receipt,cargoSourceLinks:before.links,verifiedCargoIntermediateAlias:before.links===2,payloadLinks:1};
  return {destination,receipt,verify:async()=>{
    const current=await compilerOutputSource(options),staged=await bytes(destination,1);
    if(!hasSameFile(current.data.stat,before.data.stat)||!hasSameFile(staged.stat,copied.stat)||current.links!==before.links||current.alias!==before.alias||
      current.data.receipt.sha256!==receipt.sha256||staged.receipt.sha256!==receipt.sha256||current.data.receipt.bytes!==receipt.bytes||staged.receipt.bytes!==receipt.bytes)throw fail("post-probe");
  }};
}
