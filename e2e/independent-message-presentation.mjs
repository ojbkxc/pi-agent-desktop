// Real MessageView presentation, synthetic persisted messages and local clipboard
// seam. No user session, actual model, clipboard, fork, edit or file side effects.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const widths = [1280, 800, 320];
const themes = ["light", "dark"];
const widthFilter = process.env.MESSAGE_PRESENTATION_WIDTH;
const themeFilter = process.env.MESSAGE_PRESENTATION_THEME;
assert.ok(!widthFilter || widths.includes(Number(widthFilter)), "invalid message presentation width");
assert.ok(!themeFilter || themes.includes(themeFilter), "invalid message presentation theme");
const source = `
import React,{useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {MessageView} from "./components/MessageView";
import {ComposerHistoryEditNotice} from "./components/ComposerRuntimeNotices";
const timestamp=Date.UTC(2021,10,20,12,34);
const user={role:"user",timestamp,content:[{type:"text",text:"Keep this exact prompt."},{type:"image",mimeType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAKZpXl0AAAAASUVORK5CYII="}]};
const answer={role:"assistant",timestamp,provider:"fixture",model:"long-model-identity-".repeat(24),content:[{type:"text",text:"# Result\\n\\n**Verified reading text.**"}]};
const step={...answer,content:[{type:"toolCall",toolCallId:"fixture",toolName:"read",input:{path:"fixture"}}]};
window.receipts=[];window.clipboardFailure=false;
Object.defineProperty(navigator,"clipboard",{value:{writeText:async(text)=>{window.receipts.push(["copy",text]);if(window.clipboardFailure)throw Error("fixture denied")}}});
document.execCommand=()=>false;
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[draft,setDraft]=useState("");
 const composer=useRef(null);
 window.setFixtureBusy=setBusy;
 return <main className="chat-window" data-session-busy={busy?"true":"false"} style={{width:"100%",maxWidth:window.innerWidth===800?280:820,boxSizing:"border-box",padding:16,margin:"auto",overflowX:"hidden"}}>
 <section data-testid="user"><MessageView message={user} entryId="fixture-user" editDisabled={busy} isEditing={editing}
 onEditContent={(msg,id)=>{window.receipts.push(["edit",id,msg.content]);setEditing(true);setDraft("Keep this exact prompt.");composer.current?.focus()}}
 onCancelEdit={()=>{window.receipts.push(["cancel"]);setEditing(false)}}
 onFork={(id,msg)=>window.receipts.push(["fork",id,msg.content])}/></section>
 <section data-testid="answer"><MessageView message={answer} entryId="fixture-answer"/></section>
 <section data-testid="streaming"><MessageView message={answer} isStreaming showTimestamp/></section>
 <section data-testid="tool"><MessageView message={step} toolsPending/></section>
 <section data-testid="composer">
 {editing&&<ComposerHistoryEditNotice onCancel={()=>{window.receipts.push(["cancel-composer"]);setEditing(false);composer.current?.focus()}}/>}
 <textarea ref={composer} aria-label="Fixture composer" value={draft} onChange={event=>setDraft(event.target.value)}/>
 </section>
 </main>;
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle = await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css = (await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server = createServer((req,res)=>{
  if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
  if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
  if(req.url!=="/"){res.statusCode=404;return res.end();}
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  for(const width of widths.filter(w=>!widthFilter||w===Number(widthFilter)))for(const theme of themes.filter(t=>!themeFilter||t===themeFilter)){
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:width===320,colorScheme:theme,reducedMotion:"reduce"});
    const writes=[],errors=[];
    await pinLocale(page,"en");
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",route=>{
      const r=route.request();
      if(r.url().startsWith("data:"))return route.continue();
      if(!r.url().startsWith(base))return route.abort();
      if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
      return route.continue();
    });
    try {
      await page.goto(base);
      await page.evaluate(theme=>{document.documentElement.classList.toggle("dark",theme==="dark");document.documentElement.dataset.theme=theme},theme);
      const user=page.getByTestId("user"), answer=page.getByTestId("answer");
      const edit=user.getByRole("button",{name:"Edit from here",exact:true});
      const fork=user.getByRole("button",{name:"New session",exact:true});
      const copy=user.getByRole("button",{name:"Copy",exact:true});
      await edit.waitFor();
      if(width===320){
        assert.ok((await edit.boundingBox()).height>=44,"historical edit touch target too small");
        assert.ok((await fork.boundingBox()).height>=44,"historical fork touch target too small");
        assert.ok((await copy.boundingBox()).height>=44,"copy touch target too small");
      }
      for(const locale of ["en","zh-CN","zh-TW"]){
        await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
        await page.waitForFunction(locale=>document.documentElement.lang===locale,locale);
        const translatedEdit = user.locator('.user-msg-actions button').first();
        await translatedEdit.focus();
        assert.equal(await translatedEdit.evaluate(el=>el===document.activeElement),true);
        const metrics=await page.evaluate(()=>{
          const main=document.querySelector("main");
          const row=document.querySelector(".message-user .conversation-message-footer");
          const model=document.querySelector('[data-testid="answer"] .message-assistant-model');
          return {main:main.scrollWidth-main.clientWidth,row:row.scrollWidth-row.clientWidth,model:model.scrollWidth-model.clientWidth,visible:[...row.querySelectorAll("button")].every(el=>{const a=el.getBoundingClientRect(),b=main.getBoundingClientRect();return a.left>=b.left && a.right<=b.right+1})};
        });
        assert.ok(metrics.main<=1&&metrics.row<=1&&metrics.model<=1&&metrics.visible,JSON.stringify({width,locale,metrics}));
      }
      await page.evaluate(()=>window.setFixtureLocale("en"));
      await edit.waitFor();
      await edit.focus(); await page.keyboard.press("Enter");
      const cancel=user.getByRole("button",{name:"Cancel",exact:true});
      const composer=page.getByRole("textbox",{name:"Fixture composer"});
      await cancel.waitFor();
      assert.equal(await composer.evaluate(el=>el===document.activeElement),true,"edit transfers focus to the actual composer");
      await composer.fill("edited draft stays");
      await cancel.focus(); await cancel.press("Enter");
      await edit.waitFor();
      assert.equal(await edit.evaluate(el=>el===document.activeElement),true,"cancel restores the same historical action focus");
      assert.equal(await composer.inputValue(),"edited draft stays");
      // Running while edit is open still permits cancel, but never a new edit.
      await edit.press("Enter"); await cancel.waitFor();
      await page.evaluate(()=>window.setFixtureBusy(true));
      assert.ok(await cancel.isEnabled());
      await cancel.focus(); await cancel.press("Enter");
      await page.waitForFunction(()=>document.activeElement?.classList.contains("conversation-message-copy"));
      assert.ok(await edit.isDisabled());
      await page.evaluate(()=>window.setFixtureBusy(false));
      await page.waitForFunction(()=>!document.querySelector(".user-msg-actions button")?.disabled);
      const localized = {en:["Editing earlier message","Cancel edit"],"zh-CN":["正在编辑历史消息","取消编辑"],"zh-TW":["正在編輯歷史訊息","取消編輯"]};
      // Actual notice stays beside the composer, independent of where the old bubble is scrolled.
      for (const [locale,[title,label]] of Object.entries(localized)) {
        await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
        await page.waitForFunction(locale=>document.documentElement.lang===locale,locale);
        const rowEdit=user.locator(".user-msg-actions button").first();
        await rowEdit.focus(); await rowEdit.press("Enter");
        const notice=page.locator(".composer-history-edit-notice");
        await notice.getByText(title,{exact:true}).waitFor();
        const abandon=notice.getByRole("button",{name:label,exact:true});
        const rect=await abandon.boundingBox();
        assert.ok(rect.x>=0&&rect.x+rect.width<=width);
        if(width===320)assert.ok(rect.height>=44);
        await composer.fill("draft should remain "+locale);
        if(width===320)await abandon.tap();else {await abandon.focus();await abandon.press("Enter");}
        await notice.waitFor({state:"detached"});
        assert.equal(await composer.evaluate(el=>el===document.activeElement),true);
        assert.equal(await composer.inputValue(),"draft should remain "+locale);
      }
      await page.evaluate(()=>window.setFixtureLocale("en"));
      await edit.waitFor();
      await page.evaluate(()=>window.setFixtureBusy(true));
      await page.waitForFunction(()=>document.querySelector(".user-msg-actions button")?.disabled===true);
      assert.equal(await fork.isEnabled(),true);
      await fork.focus(); await fork.press("Enter");
      await page.evaluate(()=>window.setFixtureBusy(false));
      await copy.focus(); await page.keyboard.press("Enter");
      await user.getByRole("button",{name:"Copied",exact:true}).waitFor();
      await page.evaluate(()=>{document.activeElement.blur();window.clipboardFailure=true});
      await page.mouse.move(0,0);
      // The copied state is already present, but the prior hover/focus opacity
      // transition can still be settling on CI. Wait for that finite actual
      // CSS transition, not a relaxed opacity threshold or the feedback timer.
      await page.waitForFunction(()=>{
        const group=document.querySelector('[data-testid="user"] .message-copy-actions');
        if(!group||group.closest(".conversation-message-footer")?.dataset.feedback!=="true")return false;
        void getComputedStyle(group).opacity;
        return !group.getAnimations().some(animation=>animation instanceof CSSTransition&&animation.transitionProperty==="opacity"&&animation.playState==="running");
      },undefined,{timeout:800});
      const visibleFeedback=await user.locator(".message-copy-actions").evaluate(el=>getComputedStyle(el).opacity);
      assert.equal(visibleFeedback,"1","copy receipt remains visible off hover");
      assert.equal(await user.getByRole("button",{name:"Copied",exact:true}).count(),1,"receipt is still current after transition");
      await answer.getByRole("button",{name:"Copy",exact:true}).focus();
      await page.keyboard.press("Enter");
      await answer.getByRole("button",{name:"Copy failed",exact:true}).waitFor();
      assert.equal(await page.getByTestId("streaming").locator(".message-copy-action").count(),0);
      assert.equal(await page.getByTestId("tool").locator(".message-copy-action").count(),0);
      await answer.getByText("Verified reading text.",{exact:true}).waitFor();
      const events=await page.evaluate(()=>window.receipts);
      assert.deepEqual(events.map(e=>e[0]),["edit","cancel","edit","cancel","edit","cancel-composer","edit","cancel-composer","edit","cancel-composer","fork","copy","copy"]);
      assert.equal(events[0][1],"fixture-user");
      assert.deepEqual(events[0][2],events[10][2]);
      assert.equal(events[0][2][1].type,"image");
      assert.equal(events[11][1],"Keep this exact prompt.");
      assert.equal(events[12][1],"# Result\n\n**Verified reading text.**");
      assert.deepEqual(errors,[]);
      assert.deepEqual(writes,[]);
      console.log(`PASS: message reading/action presentation ${width}px ${theme} (three locales, real callbacks, copy receipt, streaming and tool state)`);
    }finally{await page.close();}
  }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
