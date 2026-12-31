import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

// Real React rendering, not a hosted WebView or a provider invocation.
const observer=await readFile("src-tauri/src/packaged_workbench_observer.js","utf8");
const predicate=observer.slice(observer.indexOf("  function coldVisibility("),observer.indexOf("  // Emit only the final"));
const texts=["combined-workbench-fixed-synthetic-session","fixed reply","fixture PIXH request","fixture PIXH response"];
const ids=["combined-user","combined-assistant","new-user","new-assistant"];
const {outputFiles:[bundle]}=await build({stdin:{contents:`
 import React from "react";import {createRoot} from "react-dom/client";import {MessageView} from "./components/MessageView";import {I18nProvider} from "./hooks/useI18n";import {withAgentTeamRequest} from "./lib/agent-team-request";
 const texts=${JSON.stringify(texts)},ids=${JSON.stringify(ids)};
 const root=createRoot(document.getElementById("root"));window.renderHistory=decorated=>root.render(<I18nProvider>{texts.map((t,i)=><section key={ids[i]} data-entry-id={ids[i]}><MessageView entryId={ids[i]} message={i%2===0?{role:"user",content:decorated?withAgentTeamRequest(t):t,timestamp:1}:{role:"assistant",content:[{type:"text",text:t}],timestamp:1,stopReason:"stop"}} /></section>)}</I18nProvider>);window.renderHistory(false);
 `,resolveDir:process.cwd(),loader:"tsx"},write:false,bundle:true,platform:"browser",format:"iife",jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'},logLevel:"silent"});
const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
try {
 const page=await browser.newPage();await pinLocale(page,"en");
 const fixtureUrl="http://127.0.0.1:30142/";
 await page.route("**/*",r=>r.request().url()===fixtureUrl?r.fulfill({status:200,contentType:"text/html",body:'<div id="root"></div>'}):r.abort());
 await page.goto(fixtureUrl);await page.addScriptTag({content:bundle.text});
 await page.waitForSelector(".message-user-bubble .markdown-user-message");
 const verify=()=>page.evaluate(({texts,ids,predicate})=>{
   const [title,reply,fixturePrompt,fixtureReply]=texts,visible=el=>el.getClientRects().length>0;
   return eval(predicate+";coldVisibility({entryIds:ids})");
 },{texts,ids,predicate});
 assert.deepEqual(await verify(),ids.map(()=>"ok"));
 await page.evaluate(()=>window.renderHistory(true));await page.waitForFunction(()=>document.querySelector(".message-user-bubble")?.textContent?.trim()!=="combined-workbench-fixed-synthetic-session");
 // Both users contain real chip text in the outer bubble, but their semantic
 // message content is unchanged. The native transcript validator remains separate.
 for(const i of [0,2])assert.notEqual((await page.locator('[data-entry-id="'+ids[i]+'"] .message-user-bubble').textContent()).trim(),texts[i]);
 assert.deepEqual(await verify(),ids.map(()=>"ok"));
 await page.locator(".markdown-user-message").first().evaluate(el=>{const dup=el.cloneNode(true);dup.hidden=true;el.after(dup);});
 assert.deepEqual(await verify(),["content-multiple","ok","ok","ok"]);
 console.log("Real MessageView Chromium: exact, decorated, hidden duplicate passed.");
} finally {await browser.close();}
