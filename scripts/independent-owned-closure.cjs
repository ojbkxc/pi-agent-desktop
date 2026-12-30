/** Trusted, child-only observed module-graph gate for private candidate probes.
 * This is not a sandbox, nor evidence about future dynamic imports. */
/* eslint-disable @typescript-eslint/no-require-imports -- synchronous CommonJS Node preload */
const {registerHooks}=require("node:module");
const {realpathSync,lstatSync,writeSync}=require("node:fs");
const {relative,sep}=require("node:path");
const {fileURLToPath}=require("node:url");
const {isMainThread}=require("node:worker_threads");
/* eslint-enable @typescript-eslint/no-require-imports */
const root=process.cwd(),pid=process.pid;
const syntheticTest=process.env.NODE_TEST_CONTEXT&&process.env.PI_OWNED_CLOSURE_TEST==="fixed-synthetic-fixture";
if(!isMainThread||(!syntheticTest&&process.versions.node!=="22.19.0")||realpathSync(root)!==root||typeof registerHooks!=="function")throw Error("owned closure unsupported");
const seen=new Set();let rejected=false;
function emit(kind,path){
 const b=Buffer.from(JSON.stringify({pid,kind,...(path===undefined?{}:{path})})+"\n");let off=0;
 while(off<b.length){const n=writeSync(3,b,off,b.length-off);if(n<=0)throw Error("owned closure evidence write");off+=n;}
}
function refuse(){if(!rejected){rejected=true;emit("rejected");}throw Error("owned closure refused");}
function check(raw){
 if(typeof raw!=="string")return refuse();if(raw.startsWith("node:"))return null;
 let full;try{if(!raw.startsWith("file:"))return refuse();const url=new URL(raw);if(url.search||url.hash)return refuse();full=fileURLToPath(url);}catch{return refuse();}
 const rel=relative(root,full).split(sep).join("/");
 if(!full.startsWith(root+sep)||!rel||rel.length>4096||rel.startsWith("../")||/[\\\p{Cc}]/u.test(rel)||rel.includes("/@earendil-works/pi-coding-agent/dist/bundle/"))return refuse();
 try{const st=lstatSync(full);if(realpathSync(full)!==full||!st.isFile()||st.nlink!==1)return refuse();}catch{return refuse();}
 return rel;
}
function observe(rel,kind){
 if(rel===null)return;const key=kind+"\0"+rel;if(seen.has(key))return;
 if(seen.size>=100000)return refuse();seen.add(key);emit(kind,rel);
}
emit("started");
registerHooks({resolve(specifier,context,next){const result=next(specifier,context);observe(check(result.url),"resolve");return result;},load(url,context,next){const rel=check(url),result=next(url,context);observe(rel,"load");return result;}});
