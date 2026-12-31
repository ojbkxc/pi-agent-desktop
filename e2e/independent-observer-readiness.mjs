// Browser-level scheduling regression for the real native observer scripts.
// A delayed synthetic DOM isolates observer timing; its click handler records
// the actual browser event, never manufactures URL/history or a native receipt.
// The packaged candidate itself is still the real application integration gate.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const html = `<!doctype html><html class="native-desktop"><body>
<div class="sidebar-project-tree" role="tree" aria-busy="true">
<button data-sidebar-tree-row role="treeitem" aria-selected="false"><span class="session-item-title">combined-workbench-fixed-synthetic-session</span></button>
</div><script src="/_next/static/fixture.js"></script><script>
window.observations={phases:[],clicks:0,earlyClicks:0,unexpected:0};
window.__TAURI_INTERNALS__={invoke:async(command,payload)=>{
 if(command.endsWith("_phase")) window.observations.phases.push(payload.phase);
 else ++window.observations.unexpected;
 return {status:"diagnostic"};
}};
const sidebar=document.querySelector(".sidebar-project-tree"),row=sidebar.querySelector("[data-sidebar-tree-row]");
row.addEventListener("click",()=>{
 ++window.observations.clicks;
 if(sidebar.getAttribute("aria-busy")!=="false"||!document.querySelector(".chat-input-textarea"))++window.observations.earlyClicks;
 else row.setAttribute("aria-selected","true");
});
// Catalogue arrives first, then the actual screen is committed.
setTimeout(()=>{
 const composer=document.createElement("textarea");composer.className="chat-input-textarea";document.body.append(composer);
},350);
setTimeout(()=>sidebar.setAttribute("aria-busy","false"),550);
</script></body></html>`;
const server=createServer((req,res)=>{
 if(req.url==="/"){res.setHeader("Content-Type","text/html");return res.end(html);}
 if(req.url==="/_next/static/fixture.js"){res.setHeader("Content-Type","text/javascript");return res.end("");}
 res.statusCode=404;res.end();
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base="http://127.0.0.1:"+server.address().port;
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 // Mirror packaged_initialization_script's exact native-only invocation;
 // the source now exports an inert async expression until the native gate
 // supplies its explicit false (idle) or true (synthetic prompt) argument.
 for(const [name,invocation] of [["packaged_workbench_observer.js","(false);"],["packaged_workbench_observer.js","(true);"],["combined_workbench_probe.js",""]]){
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  try {
   await pinLocale(page);
   await page.route("**/*",route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
   await page.addInitScript({content:(await readFile(new URL("../src-tauri/src/"+name,import.meta.url),"utf8"))+invocation});
   await page.goto(base);
   await page.waitForFunction(()=>window.observations?.clicks===1,undefined,{timeout:4000});
   await page.waitForTimeout(450);
   const result=await page.evaluate(()=>window.observations);
   assert.equal(result.earlyClicks,0);assert.equal(result.clicks,1);
   assert.equal(result.unexpected,0,"no URL/history or native receipt synthesized");
   assert.equal(page.url(),base+"/");
   for(const [before,after] of [["synthetic-row-visible","composer-visible"],["composer-visible","navigation-ready"],["navigation-ready","synthetic-row-clicked"],["synthetic-row-clicked","synthetic-row-selected"]]){
    assert.ok(result.phases.includes(before)&&result.phases.includes(after)&&result.phases.indexOf(before)<result.phases.indexOf(after),JSON.stringify(result.phases));
   }
   console.log("PASS: "+name+invocation+" actual one-click readiness and no fake receipt");
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
