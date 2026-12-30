/* Test-only Node preload: refuse non-loopback socket connections during the
 * standalone build/runtime rehearsal. Not a system firewall or sandbox. */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node CJS preload
const net = require("node:net");
const connect = net.Socket.prototype.connect;
const loopback = host => host === undefined || host === null || host === "localhost" || host === "127.0.0.1" || host === "::1";
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === "object" && first !== null ? first : typeof first === "number" ? { host: typeof args[1] === "string" ? args[1] : undefined } : { path: first };
  if (options.path && process.env.PI_INDEPENDENT_STRICT_LOOPBACK === "1") throw new Error("Standalone rehearsal refuses Unix socket connection");
  if (!options.path && !loopback(options.host)) throw new Error("Standalone rehearsal refuses non-loopback Node socket connection");
  return connect.apply(this, args);
};

// Test-only Windows startup marker. The exact admitted executable and fixture
// directories derive the destination; the environment never selects it.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node CJS preload
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node CJS preload
const path = require("node:path").win32;
const evidenceName="windows-standalone-startup.evidence";
function ordinaryWindowsPath(value){
  if(typeof value!=="string")return null;
  let plain=value.replaceAll("/","\\");
  if(plain.startsWith("\\\\?\\"))plain=plain.slice(4);
  if(!/^[a-z]:\\/i.test(plain)||plain.split("\\").some(part=>part==="."||part===".."))return null;
  return path.normalize(plain);
}
const samePath=(a,b)=>typeof a==="string"&&typeof b==="string"&&a.toLowerCase()===b.toLowerCase();
function windowsStartupScope({platform,executable,cwd,argv,env,canonical}){
  if(platform!=="win32"||env.PIXH_NATIVE_CUSTODY_FIXTURE!=="1"||env.PIXH_WINDOWS_STANDALONE_CUSTODY!=="1"||argv.length!==2)return null;
  const node=ordinaryWindowsPath(executable),directory=ordinaryWindowsPath(cwd),script=ordinaryWindowsPath(argv[1]);
  if(!node||!directory||!script||!samePath(path.basename(node),"node-x64.exe")||!samePath(script,path.join(directory,"server.js")))return null;
  const base=path.dirname(node),checkout=ordinaryWindowsPath(env.PIXH_WINDOWS_STANDALONE_BUILD_ROOT);
  if(!path.basename(base).toLowerCase().startsWith("independent-standalone-")||path.basename(base).length<="independent-standalone-".length||!checkout)return null;
  const readback=samePath(directory,path.join(base,"private-byte-readback"));
  if(!readback&&!samePath(directory,path.join(checkout,".next-desktop","standalone")))return null;
  const root=readback?path.join(base,"private-portable-runtime-home"):base;
  if(!samePath(ordinaryWindowsPath(env.PI_INDEPENDENT_DATA_ROOT),root))return null;
  // Only query paths already admitted by the exact shape above.
  for(const [value,kind] of [[node,"file"],[base,"directory"],[directory,"directory"],[script,"file"],[root,"directory"]]){
    if(!samePath(ordinaryWindowsPath(canonical(value,kind)),value))return null;
  }
  return root;
}
function observeWindowsStartup(record,expectedPort,schedule=setTimeout){
  const listen=net.Server.prototype.listen,wrapped=new WeakSet();let ticks=false;
  const mark=stage=>{try{record(stage);}catch{/* diagnostic only */}};
  const matches=server=>{try{const address=server.address();return !!address&&typeof address==="object"&&address.address==="127.0.0.1"&&address.port===expectedPort;}catch{return false;}};
  const observe=server=>{
    if(wrapped.has(server))return;
    wrapped.add(server);
    const emit=server.emit;
    server.emit=function(event,...args){
      // Record event dispatch before application handlers; never inspect
      // request/response fields, never alter original event dispatch order.
      try{
        if((event==="connection"||event==="request")&&matches(this)){
          if(event==="connection")mark("connection-accepted");
          else{
            mark("request-received");
            const response=args[1];
            if(response&&typeof response.once==="function")response.once("finish",()=>mark("response-finished"));
          }
        }
      }catch{/* diagnostic never changes handler behavior */}
      return Reflect.apply(emit,this,[event,...args]);
    };
  };
  net.Server.prototype.listen=function(...args){
    mark("listen-called");
    this.once("listening",()=>{
      if(!matches(this)){mark("different-listener");return;}
      mark("expected-loopback-listening");
      try{observe(this);}catch{/* diagnostic only */}
      if(!ticks){ticks=true;
        try{if(typeof setImmediate==="function")setImmediate(()=>mark("event-loop-immediate")).unref?.();}catch{/* diagnostic only */}
        for(const [ms,stage] of [[1000,"event-loop-tick-1s"],[10000,"event-loop-tick-10s"]]){
        try{schedule(()=>mark(stage),ms).unref?.();}catch{/* diagnostic only */}
      }}
    });
    return listen.apply(this,args);
  };
}
const instrumentationStages=new Set(["instrumentation-import-begin","instrumentation-import-end","instrumentation-register-begin","instrumentation-register-end","instrumentation-register-return","after-register-microtask","background-jobs-import-begin","background-jobs-import-end","network-proxy-done"]);
function installWindowsInstrumentationMarker(record,target=globalThis){
  const key=Symbol.for("pixh.private.windows-standalone-startup");
  if(Object.hasOwn(target,key))return false;
  Object.defineProperty(target,key,{value:stage=>{if(typeof stage==="string"&&instrumentationStages.has(stage))try{record(stage);}catch{/* diagnostic only */}},enumerable:false,writable:false,configurable:false});
  return true;
}
function startWindowsStartupEvidence(){
  if(process.platform!=="win32")return;
  let fd;
  try{
    const canonical=(value,kind)=>{const st=fs.lstatSync(value);if(st.isSymbolicLink()||(kind==="file"?!st.isFile()||st.nlink!==1:!st.isDirectory()))return null;return fs.realpathSync.native(value);};
    const root=windowsStartupScope({platform:process.platform,executable:process.execPath,cwd:process.cwd(),argv:process.argv,env:process.env,canonical});
    const expectedPort=Number(process.env.PORT);
    if(!root||!Number.isInteger(expectedPort)||expectedPort<1||expectedPort>65535)return;
    fd=fs.openSync(path.join(root,evidenceName),"wx",0o600);
    const seen=new Set();
    const record=stage=>{if(seen.has(stage)||seen.size>=21)return;seen.add(stage);try{fs.writeSync(fd,stage+"\n");}catch{/* diagnostic never alters application behavior */}};
    record("preload-start");
    installWindowsInstrumentationMarker(record);
    observeWindowsStartup(record,expectedPort);
    process.on("uncaughtExceptionMonitor",()=>record("uncaught"));
    process.once("exit",()=>{record("process-exit");try{fs.closeSync(fd);}catch{/* diagnostic only */}});
  }catch{if(fd!==undefined)try{fs.closeSync(fd);}catch{/* diagnostic only */}}
}
startWindowsStartupEvidence();
module.exports={windowsStartupScope,observeWindowsStartup,installWindowsInstrumentationMarker};
