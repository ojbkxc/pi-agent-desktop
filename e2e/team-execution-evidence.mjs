// Real evidence disclosure with controlled, read-only fixture HTTP. No model or desktop IPC.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const sample = JSON.parse(await readFile("tests/fixtures/team-execution-v1.json", "utf8"));
const bundle = await build({
  stdin: { contents: `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { I18nProvider } from "./hooks/useI18n";
    import { TeamExecutionEvidence } from "./components/AgentTeams/TeamExecutionEvidence";
    function App() {
      const [enabled, setEnabled] = useState(true);
      const snapshot = {team:{id:"Team Fixture",incarnationId:"inc-fixture"},members:[{id:"worker-a",name:"Worker A"}],tickets:[{id:"task-1",subject:"Verify deliverable",assignments:[{id:"assignment-1",memberId:"worker-a"}]}]};
      return <main className="agent-teams-view"><button onClick={()=>setEnabled(v=>!v)}>Toggle live</button><TeamExecutionEvidence key={String(enabled)} snapshot={snapshot} enabled={enabled} onInspectMember={id=>window.lastInspection="member:"+id} onInspectTask={id=>window.lastInspection="task:"+id}/></main>;
    }
    createRoot(document.querySelector("#root")).render(<I18nProvider><App/></I18nProvider>);
  `, resolveDir: process.cwd(), loader: "jsx" },
  bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
});
const css = (await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(path => readFile(path,"utf8"))))
  .map(s => s.replace(/^@import[^;]*;/gm,"")).join("\n");
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport:{width,height:800} });
    await page.clock.install();
    await pinLocale(page,"en");
    let mode = "native", reads = 0;
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://execution.test/**", async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (path === "/") return route.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/app.js"></script>'});
      if (path === "/app.js") return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
      if (path === "/style.css") return route.fulfill({contentType:"text/css",body:css});
      assert.equal(req.method(),"GET");
      assert.equal(path,"/api/teams/team-fixture/execution");
      reads++;
      if (mode === "bad") return route.fulfill({json:{...sample,teamId:"wrong"}});
      if (mode === "unavailable") return route.fulfill({status:503,json:{code:"execution_snapshot_unavailable"}});
      if (mode === "legacy") return route.fulfill({json:{...sample,incarnationId:null,revision:null,workers:[{
        ...sample.workers[0],attemptId:null,host:"unknown",activity:"unknown"
      }]}});
      return route.fulfill({json:sample});
    });
    try {
      await page.goto("http://execution.test/");
      const evidence = page.getByTestId("team-execution-evidence");
      await evidence.locator("summary").first().waitFor();
      assert.equal(reads,0,"collapsed evidence does not fetch");
      await evidence.locator("summary").first().focus();
      await page.keyboard.press("Enter");
      await evidence.getByText("Worker A",{exact:true}).waitFor();
      await evidence.getByText("Verify deliverable",{exact:true}).waitFor();
      const row = evidence.locator(".agent-teams-evidence-row").first();
      await row.getByRole("button",{name:"Inspect member"}).focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.evaluate(()=>window.lastInspection),"member:worker-a");
      await row.getByRole("button",{name:"Inspect task"}).focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.evaluate(()=>window.lastInspection),"task:task-1");
      assert.ok(await evidence.locator(".agent-teams-evidence-row").nth(1).getByRole("button",{name:"Inspect task"}).isDisabled());
      await evidence.getByText("Delivery uncertain",{exact:true}).waitFor();
      await evidence.getByText("Independently accepted",{exact:true}).waitFor();
      await evidence.getByText("Review pending",{exact:true}).waitFor();
      await evidence.getByText("Result identified",{exact:true}).first().waitFor();
      await evidence.getByRole("button",{name:"Check local wire format"}).click();
      await evidence.getByText("Local Rust format check is not available on this client.",{exact:true}).waitFor();
      for (const dark of [false,true]) {
        await page.evaluate(dark=>document.documentElement.classList.toggle("dark",dark),dark);
        assert.ok(await evidence.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1 && el.scrollWidth<=el.clientWidth+1));
      }
      await page.clock.fastForward(31_000);
      await evidence.getByText(/Stale snapshot/).waitFor();
      assert.equal(reads,1,"staleness does not poll");
      assert.ok(await row.getByRole("button",{name:"Inspect member"}).isDisabled());
      assert.ok(await row.getByRole("button",{name:"Inspect task"}).isDisabled());
      mode="bad";
      await evidence.getByRole("button",{name:"Refresh evidence"}).click();
      await evidence.getByText(/Execution evidence unavailable/).waitFor();
      assert.equal(await evidence.locator(".agent-teams-evidence-row").count(),0);
      mode="unavailable";
      await evidence.getByRole("button",{name:"Refresh evidence"}).click();
      await evidence.getByText(/Execution evidence unavailable/).waitFor();
      mode="legacy";
      await evidence.getByRole("button",{name:"Refresh evidence"}).click();
      await evidence.getByText(/Team generation unverified/).waitFor();
      await evidence.getByText("worker-a",{exact:true}).first().waitFor();
      assert.equal(await evidence.getByText("Worker A",{exact:true}).count(),0);
      assert.equal(await evidence.getByText("Independently accepted",{exact:true}).count(),0);
      assert.ok(await row.getByRole("button",{name:"Inspect member"}).isDisabled());
      assert.ok(await row.getByRole("button",{name:"Inspect task"}).isDisabled());
      const before=reads;
      await page.getByRole("button",{name:"Toggle live"}).click();
      await evidence.locator("summary").first().click();
      await evidence.getByText(/Live execution evidence is not available/).waitFor();
      assert.equal(reads,before,"historical view does not fetch latest evidence");
      assert.deepEqual(errors,[]);
      console.log("PASS team execution evidence",width);
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
