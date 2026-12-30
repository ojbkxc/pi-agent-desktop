// Isolated browser fixture for the real task detail, with no API or model access.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source = `
  import React, {useState} from "react";
  import { createRoot } from "react-dom/client";
  import { AgentTeamTaskDetail } from "./components/AgentTeams/AgentTeamTaskDetail";
  import { I18nProvider } from "./hooks/useI18n";
  function App() {
    const [ticketId, setTicketId] = useState(null);
    const [missing, setMissing] = useState(false);
    window.removeTicket = () => setMissing(true);
    const base = { status:"open", dependencies:[], ownerId:null, assignments:[], source:"plan" };
    const snapshot = { team:{id:"fixture-team",incarnationId:"fixture-incarnation",name:"Fixture",status:"running",leadSessionId:null}, members:[], messages:[], tickets:[
      ...(missing ? [] : [{ ...base, id:"t1", subject:"Long task", description:"Long task detail. ".repeat(1500), dependencies:["ghost","t2"] }]),
      { ...base, id:"t2", subject:"Next task" }
    ] };
    return <I18nProvider initialLocale="en">
      <button onClick={() => setTicketId("t1")}>Open task</button>
      {ticketId && <AgentTeamTaskDetail snapshot={snapshot} ticketId={ticketId}
        onSelectTicket={setTicketId} onClose={() => setTicketId(null)} />}
    </I18nProvider>
  }
  createRoot(document.querySelector("#root")).render(<App/>);
`;
const bundle = await build({ stdin:{contents:source, resolveDir:process.cwd(), loader:"jsx"},
  bundle:true, platform:"browser", format:"iife", write:false, jsx:"automatic", define:{"process.env.NODE_ENV":'"production"'} });
const css = (await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p => readFile(p,"utf8"))))
  .map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server = createServer((req,res) => {
  if (req.url === "/bundle.js") { res.setHeader("Content-Type","text/javascript"); return res.end(bundle.outputFiles[0].contents); }
  if (req.url === "/style.css") { res.setHeader("Content-Type","text/css"); return res.end(css); }
  if (req.url !== "/") { res.statusCode=404; return res.end(); }
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  for (const width of [1280,390]) {
    const page = await browser.newPage({ viewport:{width,height:640}, reducedMotion:"reduce" });
    const errors=[];
    page.on("pageerror", e => errors.push(e.message));
    await pinLocale(page,"en");
    await page.route("**/*", route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    try {
      await page.goto(base);
      await page.getByRole("button",{name:"Open task"}).click();
      const detail=page.getByTestId("agent-teams-task-detail");
      await detail.waitFor();
      const box=await detail.boundingBox();
      assert.ok(box.y >= 0 && box.x >= 0 && box.y+box.height <=640 && box.x+box.width<=width, JSON.stringify(box));
      const close=detail.locator("button").first(), body=detail.locator("[data-task-detail-body]");
      assert.ok((await close.boundingBox()).y>=0);
      assert.ok(await body.evaluate(e => e.scrollHeight > e.clientHeight));
      // The long prose appears before dependency actions. Keyboard users
      // need a focusable scrolling region, not a Tab jump to the bottom.
      await page.waitForFunction(()=>document.activeElement?.getAttribute("data-task-id")==="t1");
      await page.keyboard.press("Tab");
      assert.equal(await close.evaluate(el=>document.activeElement===el),true);
      await page.keyboard.press("Tab");
      assert.equal(await body.evaluate(el=>document.activeElement===el),true,"Tab reaches task prose before dependency controls");
      assert.equal(await body.evaluate(el=>el.scrollTop),0);
      assert.equal(await body.getAttribute("role"),"region");
      assert.equal(await body.getAttribute("aria-label"),"Long task");
      assert.equal(await body.evaluate(el=>getComputedStyle(el).outlineStyle),"solid");
      assert.equal(await body.evaluate(el=>getComputedStyle(el).outlineWidth),"2px");
      const documentScroll=await page.evaluate(()=>document.scrollingElement?.scrollTop);
      await page.keyboard.press("PageDown");
      await page.waitForFunction(()=>document.querySelector("[data-task-detail-body]")?.scrollTop>0);
      assert.equal(await page.evaluate(()=>document.scrollingElement?.scrollTop),documentScroll);
      const ghost=detail.locator('[data-jump-ticket="ghost"]');
      assert.ok(await ghost.isDisabled());
      assert.ok(await ghost.textContent().then(t => t.includes("Not in snapshot")));
      await detail.locator('[data-jump-ticket="t2"]').click();
      await page.waitForFunction(()=>document.activeElement?.getAttribute("data-task-id")==="t2");
      await page.keyboard.press("Escape");
      await detail.waitFor({state:"detached"});
      await page.waitForFunction(()=>document.activeElement?.textContent==="Open task");
      await page.getByRole("button",{name:"Open task"}).click();
      await detail.waitFor();
      await page.evaluate(()=>window.removeTicket());
      await detail.getByRole("status").waitFor();
      assert.equal(await detail.getByRole("status").textContent(),"Task is not present in this snapshot.");
      assert.equal(await body.getAttribute("tabindex"),null,"missing task does not create an empty focus stop");
      await detail.locator("button").first().click();
      await detail.waitFor({state:"detached"});
      assert.deepEqual(errors,[]);
      console.log(`PASS: task detail at ${width}px (bounded scroll, missing dependency, jump focus, Esc and snapshot disappearance)`);
    } finally { await page.close(); }
  }
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
