// Long actual PlanCard/PlanEditor review fixture. Closing an unsaved draft
// must surface a visible, focused decision without issuing a mutation.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const initial={
 planId:"p1",sessionId:"lead",teamName:"demo",incarnationId:"inc1",state:"review_pending",revision:3,updatedAt:0,
 leaderRuntime:{providerId:"fixture",modelId:"default"},
 members:Array.from({length:12},(_,i)=>({id:"m"+(i+1),name:"worker-"+(i+1),agentType:"worker",runtime:{providerId:"fixture",modelId:"old-"+(i+1)}})),
 tasks:Array.from({length:20},(_,i)=>({id:"t"+(i+1),subject:"Fixture dependency task "+(i+1),dependencies:i?["t"+i]:[],ownerId:"m"+(i%12+1)})),
};
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {useTeamPlan} from "./hooks/useTeamPlan";
import {AgentTeamPlanCard} from "./components/AgentTeams/AgentTeamPlanCard";
window.__escaped=0;
window.addEventListener("keydown",event=>{if(event.key==="Escape"&&!event.defaultPrevented)window.__escaped++;});
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const p=useTeamPlan("demo");
 return <div style={{maxWidth:850,margin:"20px auto",padding:"12px"}}>
   <AgentTeamPlanCard {...p} defaultModelRef="fixture/default" onApprove={(edits,reviewed)=>void p.saveAndApprove(edits,reviewed)} onReload={p.refresh}/>
 </div>;
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
let current=initial,writes=[];
const server=createServer(async(req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url==="/")return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
 res.setHeader("Content-Type","application/json");
 if(req.method==="GET"&&req.url==="/api/teams/demo/plan")return res.end(JSON.stringify({plan:current}));
 if(req.method!=="GET"){
  let body="";for await(const part of req)body+=part;
  writes.push({method:req.method,url:req.url,body:JSON.parse(body||"{}")});
  if(req.url==="/api/teams/demo/plan/approve"&&req.method==="POST")return res.end(JSON.stringify({ok:true,requestId:`desktop-approve-${current.planId}-r${current.revision}`,approvalDelivery:"delivered"}));
  res.statusCode=400;return res.end("{}");
 }
 res.statusCode=404;return res.end("{}");
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/independent-plan-discard-focus";
await mkdir(out,{recursive:true});
const copy={
 en:{keep:"Keep editing",discard:"Discard and close",prompt:"Discard the unsaved changes?"},
 "zh-CN":{keep:"继续编辑",discard:"放弃并关闭",prompt:"放弃未保存的修改？"},
 "zh-TW":{keep:"繼續編輯",discard:"放棄並關閉",prompt:"放棄未儲存的修改？"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,384,320].filter(width=>!process.env.E2E_PLAN_DISCARD_WIDTH||String(width)===process.env.E2E_PLAN_DISCARD_WIDTH);
 const schemes=["light","dark"].filter(scheme=>!process.env.E2E_PLAN_DISCARD_THEME||scheme===process.env.E2E_PLAN_DISCARD_THEME);
 assert.ok(widths.length&&schemes.length,"invalid local viewport selection");
 for(const width of widths)for(const colorScheme of schemes){
  current=structuredClone(initial);writes=[];
  const height=width===320?500:800;
  const page=await browser.newPage({viewport:{width,height},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],external=[];page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{
   if(!route.request().url().startsWith(base+"/")){external.push(route.request().url());return route.abort();}
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const open=page.getByTestId("team-plan-open"),editor=page.getByTestId("team-plan-editor"),scroll=page.getByTestId("team-plan-scroll"),close=page.getByTestId("team-plan-close"),approval=page.getByTestId("team-plan-approve"),
     prompt=page.getByTestId("team-plan-discard-prompt"),keep=page.getByTestId("team-plan-discard-cancel"),discard=page.getByTestId("team-plan-discard-confirm"),footer=page.getByTestId("team-plan-decision-footer");
   const isolation=editor.locator('label').filter({hasText:/worktree/i}).locator('input[type=checkbox]');
   const key=async locator=>{await locator.focus();await page.keyboard.press("Enter");};
   await key(open);await editor.waitFor();await isolation.check();
   assert.equal(await isolation.isChecked(),true);
   // Simulate a user looking at the top of a long list when they press the
   // fixed close button. The original confirmation was out of sight below.
   await scroll.evaluate(el=>{el.scrollTop=0;assertLong(el);function assertLong(el){if(el.scrollHeight<=el.clientHeight)throw Error("fixture must scroll");}});
   await key(close);await prompt.waitFor();
   assert.equal(await prompt.evaluate(el=>!el.closest('[data-testid="team-plan-scroll"]')),true);
   assert.equal(await footer.locator('[data-testid="team-plan-discard-prompt"]').count(),1);
   assert.equal(await keep.evaluate(el=>document.activeElement===el),true);
   assert.equal(await approval.count(),0);assert.equal(await isolation.isDisabled(),true);assert.deepEqual(writes,[]);
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await prompt.getByText(labels.prompt,{exact:true}).waitFor();
    await keep.waitFor();
    assert.equal(await keep.textContent(),labels.keep);assert.equal(await discard.textContent(),labels.discard);
    const rect=await prompt.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width+1&&rect.y>=0&&rect.y+rect.height<=height+1,JSON.stringify(rect));
    if(width<=384){assert.ok((await keep.boundingBox()).height>=44);assert.ok((await discard.boundingBox()).height>=44);}
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await key(keep);await prompt.waitFor({state:"detached"});
   assert.equal(await close.evaluate(el=>document.activeElement===el),true);
   assert.equal(await isolation.isChecked(),true);assert.equal(await isolation.isDisabled(),false);
   // Esc starts the same decision from the actual edited field; pressing
   // Esc again cancels it, restoring that exact checkbox and retaining draft.
   await isolation.focus();await page.keyboard.press("Escape");await prompt.waitFor();
   assert.equal(await keep.evaluate(el=>document.activeElement===el),true);
   await page.keyboard.press("Escape");await prompt.waitFor({state:"detached"});
   assert.equal(await isolation.evaluate(el=>document.activeElement===el),true);
   assert.equal(await isolation.isChecked(),true);
   // A concurrent revision while the decision is pending keeps both stale
   // draft and confirmation; it cannot approve, reload or write implicitly.
   await key(close);await prompt.waitFor();
   current={...initial,revision:4,members:[{...initial.members[0],runtime:{providerId:"fixture",modelId:"new-1"}},...initial.members.slice(1)]};
   await page.getByTestId("team-plan-conflict").waitFor();
   assert.equal(await prompt.count(),1);
   assert.equal(await page.getByTestId("team-plan-reload-draft").isDisabled(),true);
   assert.equal(await approval.count(),0);assert.deepEqual(writes,[]);
   await key(keep);await prompt.waitFor({state:"detached"});
   assert.equal(await approval.isDisabled(),true);assert.equal(await isolation.isChecked(),true);
   assert.equal(await page.getByTestId("team-plan-reload-draft").isDisabled(),false);
   await key(page.getByTestId("team-plan-reload-draft"));await page.getByTestId("team-plan-conflict").waitFor({state:"detached"});
   assert.equal(await isolation.isChecked(),false);assert.match(await editor.locator('[data-member-id="m1"]').innerText(),/fixture\/new-1/);
   // Explicit discard is the only close that destroys this edited draft.
   await isolation.check();await key(close);await prompt.waitFor();
   await key(discard);await editor.waitFor({state:"detached"});assert.equal(await open.evaluate(el=>document.activeElement===el),true);
   assert.deepEqual(writes,[]);assert.equal(await page.evaluate(()=>window.__escaped),0);
   await key(open);await editor.waitFor();assert.equal(await isolation.isChecked(),false);
   // Approval after a fresh review remains available and carries exact scope.
   await approval.click();await approval.waitFor({state:"detached"});
   assert.deepEqual(writes,[{method:"POST",url:"/api/teams/demo/plan/approve",body:{planId:"p1",sessionId:"lead",incarnationId:"inc1",expectedRevision:4}}]);
   assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   console.log(`${width}/${colorScheme}/${height}: visible fixed discard decision, keyboard focus, stale draft protection, three locales, exact deliberate approval`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
