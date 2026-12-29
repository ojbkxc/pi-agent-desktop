// Independent edition: render the real session-start actions and composer in
// an isolated browser. No real chat root, project files, or model request.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source = `
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {SidebarStartActions} from "./components/SidebarStartActions";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider} from "./hooks/useI18n";
function Fixture() {
  const [chatCwd,setChatCwd] = useState("/fixture/chatroot");
  const [current,setCurrent] = useState({cwd:"/fixture/project/worktree",kind:"project"});
  const [sidebar,setSidebar] = useState(true);
  const project={cwd:"/fixture/project/worktree",name:"Workshop with a long project name"};
  window.dropChatRoot=()=>setChatCwd(null);
  const create=(cwd,kind)=>{window.__starts.push({cwd,kind});setCurrent({cwd,kind});if(innerWidth<=640)setSidebar(false);};
  return <I18nProvider><div style={{height:"100dvh",display:"flex",minWidth:0,overflow:"hidden"}}>
    {sidebar&&<aside className="app-sidebar session-sidebar" style={{width:innerWidth<=640?"100%":240,flexShrink:0}}>
      <div className="session-sidebar-header"><SidebarStartActions chatCwd={chatCwd} project={project} onCreate={create}/></div>
    </aside>}
    <main style={{minWidth:0,flex:1,display:sidebar&&innerWidth<=640?"none":"flex",flexDirection:"column"}}>
      <button onClick={()=>setSidebar(!sidebar)}>Toggle fixture sidebar</button>
      <div data-testid="conversation-scope" style={{margin:"8px auto",color:"var(--text)"}}>{current.kind}: {current.cwd}</div>
      <div style={{flex:1}}/>
      <ChatInput draftKey={current.kind} isStreaming={false} onAbort={()=>{}} onSend={()=>{throw Error("unexpected model request")}}
        thinkingLevel="high" onThinkingLevelChange={()=>{}} onToolPresetChange={()=>{}} toolPreset="configured"
        cwd={current.cwd} chatOnly={current.kind==="chat"}
        model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]}/>
    </main>
  </div></I18nProvider>
}
window.__starts=[];
createRoot(document.getElementById("root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8"))))
  .map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
  if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
  if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
  if(req.url!=="/"){res.statusCode=404;res.setHeader("Content-Type","application/json");return res.end("{}");}
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  for(const width of [1280,390]) {
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:width===390,reducedMotion:"reduce"});
    await pinLocale(page,"en");
    const errors=[],writes=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",route=>{
      const request=route.request();
      if(!request.url().startsWith(base)) return route.abort();
      if(request.method()!=="GET"){writes.push(request.url());return route.abort();}
      return route.continue();
    });
    try {
      await page.goto(base);
      const chat=page.getByRole("button",{name:"New chat",exact:true});
      const project=page.getByRole("button",{name:/New session in Workshop/});
      await chat.waitFor();
      for(const button of [chat,project]) {
        const rect=await button.boundingBox();
        assert.ok(rect.x>=0 && rect.x+rect.width<=width && rect.height>=34,JSON.stringify(rect));
        if(width===390)assert.ok(rect.height>=44);
      }
      await chat.focus();
      assert.equal(await chat.evaluate(el=>el.matches(":focus-visible")),true);
      await page.keyboard.press("Enter");
      const scope=page.getByTestId("conversation-scope");
      await scope.waitFor();
      assert.equal(await scope.textContent(),"chat: /fixture/chatroot");
      const textarea=page.locator(".chat-input-textarea");
      await textarea.fill("draft stays in the conversation");
      const composer=await page.locator(".chat-composer").boundingBox();
      assert.ok(composer.x>=0 && composer.x+composer.width<=width && composer.width>100,JSON.stringify(composer));
      if(width===390)await page.getByRole("button",{name:"Toggle fixture sidebar"}).click();
      await project.click();
      assert.equal(await scope.textContent(),"project: /fixture/project/worktree");
      await textarea.fill("draft stays in the project");
      if(width===390)await page.getByRole("button",{name:"Toggle fixture sidebar"}).click();
      await chat.click();
      assert.equal(await scope.textContent(),"chat: /fixture/chatroot");
      await page.waitForFunction(()=>document.querySelector(".chat-input-textarea")?.value==="draft stays in the conversation");
      if(width===390)await page.getByRole("button",{name:"Toggle fixture sidebar"}).click();
      await page.evaluate(()=>window.dropChatRoot());
      // The fixture invokes a React state update outside a DOM interaction.
      // Wait for the actual disabled DOM property, not an arbitrary delay.
      await page.waitForFunction(()=>document.querySelector("button.sidebar-start-chat")?.disabled===true);
      assert.ok(await chat.isDisabled());
      assert.ok(await project.isEnabled());
      assert.deepEqual(await page.evaluate(()=>window.__starts),[
        {cwd:"/fixture/chatroot",kind:"chat"},{cwd:"/fixture/project/worktree",kind:"project"},{cwd:"/fixture/chatroot",kind:"chat"}
      ]);
      assert.deepEqual(writes,[]);
      assert.deepEqual(errors,[]);
      console.log(`PASS: independent start actions at ${width}px (explicit scopes, keyboard, bounded composer, draft isolation)`);
    } finally {await page.close();}
  }
} finally {await browser?.close();await new Promise(resolve=>server.close(resolve));}
