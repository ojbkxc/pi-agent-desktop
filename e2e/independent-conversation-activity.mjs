// Isolated real conversation activity components, no model or API calls.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ProcessDetailsGroup} from "./components/ProcessDetailsGroup";
import {ToolStepGroup} from "./components/ToolStepGroup";
import {summarizeToolReceipts,summarizeToolSteps} from "./lib/tool-step-groups";
const calls=[{type:"toolCall",toolCallId:"a",toolName:"bash",input:{command:"fixture command"}},{type:"toolCall",toolCallId:"b",toolName:"read",input:{path:"fixture.txt"}},{type:"toolCall",toolCallId:"c",toolName:"grep",input:{pattern:"fixture"}}];
const messages=[{role:"assistant",content:calls,timestamp:1000}];
const results=new Map([["a",{role:"toolResult",toolCallId:"a",content:[],isError:true,timestamp:2000}],["b",{role:"toolResult",toolCallId:"b",content:[],isError:false,timestamp:2000}]]);
function Fixture(){
 const {t}=useI18n(),[reveal,setReveal]=useState(false);
 return <main className="chat-window" style={{padding:16,maxWidth:820,margin:"auto"}}>
   <p className="message-user-bubble">Can you inspect the fixture?</p>
   <ProcessDetailsGroup t={t} messageCount={3} toolCallCount={3}
     toolSegments={[{category:"read",count:27},{category:"run",count:15},{category:"search",count:30}]}
     evidence={summarizeToolReceipts(calls,results)} durationMs={42100} reveal={reveal}>
     <ToolStepGroup summary={summarizeToolSteps(messages,results)} reveal={reveal}>
       <p>Nested tool detail — fixture command</p>
     </ToolStepGroup>
   </ProcessDetailsGroup>
   <article className="message-assistant" data-testid="answer">I found the result I could verify. The failed and unconfirmed operations are recorded above.</article>
   <button type="button" onClick={()=>setReveal(true)}>Reveal fixture search hit</button>
 </main>;
}
createRoot(document.querySelector("#root")).render(<I18nProvider><Fixture /></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
  if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
  if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
  if(req.url!=="/"){res.statusCode=404;return res.end();}
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  await mkdir("test-results/independent-conversation-activity",{recursive:true});
  for(const width of [1280,390])for(const theme of ["light","dark"]) {
    const page=await browser.newPage({viewport:{width,height:760},hasTouch:width===390,reducedMotion:"reduce"});
    const errors=[],writes=[];
    page.on("pageerror",e=>errors.push(e.message));
    await pinLocale(page,"en");
    await page.route("**/*",route=>{
      const r=route.request();
      if(!r.url().startsWith(base))return route.abort();
      if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
      return route.continue();
    });
    try{
      await page.goto(base);
      await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
      const trigger=page.getByRole("button",{name:/^Process details/});
      await trigger.waitFor();
      assert.equal(await trigger.getAttribute("aria-expanded"),"false");
      assert.equal(await page.getByText("Nested tool detail — fixture command").count(),0);
      const outer=await trigger.boundingBox();
      assert.ok(outer.x>=0 && outer.x+outer.width<=width);
      if(width===390)assert.ok(outer.height>=44);
      for(const selector of [".independent-activity-failed",".independent-activity-unconfirmed"]){
        const badge=trigger.locator(selector);
        await badge.waitFor();
        const rect=await badge.boundingBox();
        assert.ok(rect.x>=outer.x && rect.x+rect.width<=outer.x+outer.width+1,JSON.stringify(rect));
        assert.ok(await badge.evaluate(el=>el.scrollWidth<=el.clientWidth+1),"status must not be clipped");
      }
      assert.match(await trigger.getAttribute("aria-label"),/failed.*unconfirmed/i);
      await page.screenshot({path:`test-results/independent-conversation-activity/${width}-${theme}-folded.png`});
      await trigger.focus();
      await page.keyboard.press("Enter");
      const nested=page.locator(".tool-step-group-trigger");
      await nested.waitFor();
      assert.equal(await trigger.getAttribute("aria-expanded"),"true");
      assert.equal(await nested.locator(".tool-step-group-unconfirmed").count(),1);
      await page.getByRole("button",{name:"Show thinking",exact:true}).click();
      await page.getByRole("button",{name:"Hide thinking",exact:true}).waitFor();
      await nested.click();
      await page.getByText("Nested tool detail — fixture command").waitFor();
      await page.screenshot({path:`test-results/independent-conversation-activity/${width}-${theme}-expanded.png`});
      await trigger.click();
      assert.equal(await page.getByText("Nested tool detail — fixture command").count(),0);
      await page.getByRole("button",{name:"Reveal fixture search hit"}).click();
      await page.getByText("Nested tool detail — fixture command").waitFor();
      await page.getByTestId("answer").waitFor();
      assert.deepEqual(errors,[]);
      assert.deepEqual(writes,[]);
      console.log(`PASS: independent conversation activity at ${width}px ${theme} (visible adverse receipts, keyboard, disclosure, search reveal, answer preserved)`);
    }finally{await page.close();}
  }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
