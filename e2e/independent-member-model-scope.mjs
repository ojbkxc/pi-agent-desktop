// Real member-model panel with intercepted fixture HTTP; never contacts a model.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const bundle=await build({
  stdin:{contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {I18nProvider} from "./hooks/useI18n";
    import {TeamMemberModelPanel} from "./components/AgentTeams/TeamMemberModelPanel";
    const members=Array.from({length:24},(_,i)=>({id:"member-"+i,name:"Member "+i}));
    function Fixture(){
      const [scope,setScope]=useState("live");
      return <I18nProvider><main>
        <button onClick={()=>setScope("replay")}>Enter replay</button>
        <button onClick={()=>setScope("fresh")}>New incarnation</button>
        <button onClick={()=>setScope("conflict")}>Conflict incarnation</button>
        {scope!=="replay"&&<TeamMemberModelPanel key={scope} team="fixture-team" identity={{incarnationId:scope+"-generation",leadSessionId:"fixture-lead"}}
          members={scope==="fresh"?members.slice(0,1):members}
          memberIds={(scope==="fresh"?members.slice(0,1):members).map(m=>m.id)}
          mode="batch" onClose={()=>setScope("replay")}/>}
      </main></I18nProvider>
    }
    createRoot(document.querySelector("#root")).render(<Fixture/>);
  `,resolveDir:process.cwd(),loader:"jsx"},
  bundle:true,write:false,platform:"browser",jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}
});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
try {
  for(const width of [1280,390]){
    const page=await browser.newPage({viewport:{width,height:800}});
    await pinLocale(page,"en");
    const requests=[],errors=[];
    let release,started;
    const held=new Promise(resolve=>{release=resolve;});
    const twoStarted=new Promise(resolve=>{started=resolve;});
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("http://member-model.test/**",async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      if(path==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/app.js"></script>'});
      if(path==="/app.js")return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
      if(path==="/style.css")return route.fulfill({contentType:"text/css",body:css});
      if(path==="/api/models")return route.fulfill({json:{modelList:[{id:"fixture-model",name:"Fixture model",provider:"fixture"}]}});
      if(path==="/api/models/enabled")return route.fulfill({json:{allEnabled:true,providers:[]}});
      assert.equal(path,"/api/teams/fixture-team/members");
      assert.equal(req.method(),"PATCH");
      const body=req.postDataJSON();
      assert.equal(body.identity.leadSessionId,"fixture-lead");
      assert.ok(["live-generation","fresh-generation","conflict-generation"].includes(body.identity.incarnationId));
      requests.push(body.memberIds);
      if(body.identity.incarnationId==="conflict-generation"){
        return route.fulfill({status:409,json:{code:"team_scope_conflict",results:body.memberIds.map((memberId,i)=>({memberId,status:i===0?"uncertain":"failed",reason:"scope changed"}))}});
      }
      if(requests.length===2)started();
      if(body.memberIds.length===8){
        await held;
        return route.fulfill({json:{results:body.memberIds.map(memberId=>({memberId,name:null,status:"applied"}))}});
      }
      // The next incarnation receives malformed duplicate evidence; it must
      // visibly remain uncertain, never show applied or automatic retries.
      return route.fulfill({json:{results:[{memberId:"member-0",name:"spoof",status:"applied"},{memberId:"member-0",name:"spoof",status:"applied"}]}});
    });
    try {
      await page.goto("http://member-model.test/");
      const model=page.getByRole("button",{name:/Fixture model/});
      await model.waitFor();
      await model.click();
      const apply=page.getByRole("button",{name:"Apply",exact:true});
      await apply.click();
      await twoStarted;
      assert.equal(requests.length,2);
      assert.deepEqual(requests.flat(),Array.from({length:16},(_,i)=>"member-"+i));
      await page.getByRole("button",{name:"Enter replay",exact:true}).click();
      await page.locator(".team-member-model-panel").waitFor({state:"detached"});
      const first=page.waitForResponse(r=>r.request().method()==="PATCH");
      const second=page.waitForResponse(r=>r.request().method()==="PATCH"&&r.request().postDataJSON().memberIds[0]==="member-8");
      release();
      await Promise.all([first,second]);
      // Allow the actual throttle window and asynchronous handler to settle.
      // Assert the precise sent scopes before issuing a new-generation request.
      await page.waitForTimeout(250);
      assert.equal(requests.length,2,"a closed/replayed view must not send the third chunk");
      await page.getByRole("button",{name:"New incarnation"}).click();
      await model.waitFor();
      await model.click();
      await apply.click();
      const receipts=page.getByTestId("team-model-receipts");
      await receipts.locator('[data-status="uncertain"]').waitFor();
      assert.equal(await receipts.locator('[data-status="applied"]').count(),0);
      assert.equal(await receipts.locator('[data-status="failed"]').count(),0);
      assert.equal(requests.length,3);
      assert.deepEqual(requests[2],["member-0"]);
      await page.getByRole("button",{name:"Conflict incarnation"}).click();
      await model.waitFor();
      await model.click();
      await apply.click();
      await receipts.locator('[data-status="not_sent"]').waitFor();
      await page.waitForFunction(()=>document.querySelector("[data-testid=team-model-receipts]")?.getAttribute("data-receipt-count")==="24");
      assert.ok(requests.length===4||requests.length===5,"scope conflict must stop unsent chunks");
      assert.equal(await receipts.locator('[data-status="applied"]').count(),0);
      await receipts.locator('[data-status="uncertain"]').waitFor();
      assert.deepEqual(errors,[]);
      console.log(`PASS: scoped member model at ${width}px: two held chunks, no stale third request, duplicate receipt uncertain`);
    }finally {release();await page.close();}
  }
}finally{await browser.close();}
