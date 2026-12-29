// Mounted desktop dispatch panel, real browser, controlled read/write responses.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const bundle = await build({
  stdin: { contents: `
    import React, { StrictMode, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { I18nProvider } from "./hooks/useI18n";
    import { DispatchPanel } from "./components/AgentTeams/DispatchPanel";
    function Fixture() {
      const [stamp, setStamp] = useState(0);
      return <><button onClick={() => setStamp(s => s + 1)}>Poll fixture</button>
        <DispatchPanel team="demo" snapshotStamp={String(stamp)} addIdentity={{incarnationId:"demo-inc",leadSessionId:"lead"}}
          assignmentTargets={Array.from({length:6},(_,i)=>({name:"worker"+i,memberId:"m"+i,expectedSessionId:"s"+i}))} /></>;
    }
    createRoot(document.getElementById("root")).render(<StrictMode><I18nProvider><Fixture /></I18nProvider></StrictMode>);
  `, resolveDir: process.cwd(), loader: "jsx" },
  bundle: true, write: false, platform: "browser", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"' },
});
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
});
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await pinLocale(page, "en");
    let invalid = false;
    let posts = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const suggestions = Array.from({ length: 6 }, (_, i) => ({
      ticketId: "t" + i, kind: "assign", toMember: "worker" + i, reason: "backlog",
    }));
    const snapshot = {
      members: suggestions.map(s => ({ name: s.toMember, state: "idle", pendingCount: 0, runningCount: 0 })),
      quota: { perTeamLimit: 12, globalLimit: 32, globalWorkers: 6, rosterWorkers: 6 },
      suggestions, orphans: [],
    };
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://team-workload.test/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: '<meta name="viewport" content="width=device-width"><div id="root"></div><script src="/app.js"></script>' });
      if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
      if (path.endsWith("/workload")) return route.fulfill(invalid
        ? { status: 503, json: { code: "workload_snapshot_unavailable" } } : { json: snapshot });
      if (path.endsWith("/assignments")) {
        posts++;
        await gate;
        const body=route.request().postDataJSON();
        return route.fulfill({ json: { ...body,team:"demo",action:"assign",ok:true,
          assignment:{id:"a-"+body.ticketId,assignee:body.toMember,status:"pending",updatedAt:1},delivery:{to:body.toMember,outcome:"buffered"} } });
      }
      return route.abort();
    });
    try {
      await page.goto("http://team-workload.test/");
      await page.getByTestId("agent-teams-dispatch-batch").click();
      await page.locator(".agent-teams-dispatch-confirm button").first().click();
      // Saturate the three concurrent slots; queued requests must not start
      // after the UI has learned the ticket snapshot cannot be trusted.
      await page.waitForFunction(() => document.querySelectorAll('[data-busy="true"]').length === 3);
      invalid = true;
      await page.getByText("Poll fixture").click();
      await page.getByRole("alert").filter({ hasText: "Ticket records could not be verified" }).waitFor();
      assert.equal(await page.locator(".agent-teams-dispatch-row").count(), 0);
      assert.equal(await page.locator(".agent-teams-dispatch-empty").count(), 0);
      release();
      await page.waitForFunction(() => document.querySelector('[data-testid="agent-teams-dispatch"]').getAttribute("aria-busy") === "false");
      invalid = false;
      await page.getByText("Poll fixture").click();
      await page.waitForFunction(() => document.querySelectorAll(".agent-teams-dispatch-row").length === 6);
      assert.equal(posts, 3, "remaining candidates must not replay when the snapshot is repaired");
      assert.deepEqual(errors, []);
      console.log("PASS team workload evidence, width", width);
    } finally {
      release();
      await page.close();
    }
  }
} finally {
  await browser.close();
}
