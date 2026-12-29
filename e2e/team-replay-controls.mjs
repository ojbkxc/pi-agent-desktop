// Read-only replay regression: mount the real workbench, use isolated HTTP fixtures,
// and intercept every request. No running desktop, credentials or model required.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { createJiti } from "jiti";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const { projectTeamWorkbench } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("../lib/agent-teams-swimlane.ts");
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { AgentTeamsView } from "./components/AgentTeams/AgentTeamsView";
  import { I18nProvider } from "./hooks/useI18n";
  createRoot(document.querySelector("#root")).render(
    <I18nProvider initialLocale="en"><AgentTeamsView teamName="red" onAbortLead={() => {}} /></I18nProvider>
  );`;
const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "jsx" },
  bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } });
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map(p => readFile(p, "utf8"))))
  .map(s => s.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer((req,res) => {
  if (req.url === "/bundle.js") { res.setHeader("Content-Type","text/javascript"); return res.end(bundle.outputFiles[0].contents); }
  if (req.url === "/style.css") { res.setHeader("Content-Type","text/css"); return res.end(css); }
  if (req.url !== "/") { res.statusCode = 404; return res.end(); }
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
function snapshot(seq, teamName = "red") {
  const when = 1720000000000 + seq * 1000;
  return projectTeamWorkbench({ teamName, generatedAt:new Date(when).toISOString(), team: {
    name:teamName, createdAt:when - 60000, leadAgentId:"lead", leadSessionId:"lead-session", members:[
      {agentId:"lead",name:"Lead",cwd:"",joinedAt:when - 60000}, {agentId:"qa",name:"QA",cwd:"",joinedAt:when - 60000}
    ] }, runtimeTickets:[{ id:"task", subject:`Task frame ${seq}`, status:"open", createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[] }] });
}
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport:{width,height:800}, locale:"en-US", reducedMotion:"reduce" });
    await pinLocale(page, "en");
    const writes = [], errors = [];
    let seq = 0, wrongTeam = false;
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== base) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      if (req.method() !== "GET") { writes.push(req.method()+" "+url.pathname); return route.abort(); }
      if (url.pathname === "/api/teams") return route.fulfill({ json:{ teams:[{ name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2 }] } });
      if (url.pathname.endsWith("/workbench")) return route.fulfill({ json: snapshot(++seq, wrongTeam ? "wrong-team" : "red") });
      // Outside this fixture: fail explicitly instead of fabricating a working runtime.
      return route.fulfill({ status:503, json:{error:"Unavailable in isolated fixture"} });
    });
    try {
      await page.goto(base);
      const replay = page.locator(".agent-teams-timeline button").filter({ hasText:/^Review history$/i });
      await page.locator(".team-lifecycle-reclaim").click();
      await page.getByTestId("reclaim-confirm").waitFor();
      // Wait for real polling to produce a second frame; enter replay *at the head*.
      await replay.click();
      await page.getByText("Replay is read-only.", {exact:false}).waitFor();
      const assertReadOnly = async () => {
        assert.ok(await page.locator(".agent-teams-batch-model").isDisabled());
        assert.ok(await page.locator(".agent-teams-member-model").first().isDisabled());
        for (const selector of [".team-lifecycle-actions", '[data-testid="agent-teams-dispatch"]',
          '[data-testid="agent-teams-runtime-controls"]', '[data-testid="reclaim-confirm"]',
          '[data-testid="agent-teams-live-controls"]']) assert.equal(await page.locator(selector).count(), 0, selector);
      };
      await assertReadOnly();
      await page.locator(".agent-teams-timeline button").first().click(); // pin older frame
      await assertReadOnly();
      // Read-only member inspection still works.
      await page.locator(".agent-teams-member-chip").last().click();
      await page.locator(".agent-teams-member-chip[aria-pressed=true]").waitFor();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.getByRole("button", {name:"Back to live"}).click();
      await page.locator(".team-lifecycle-actions").waitFor();
      assert.equal(await page.getByTestId("reclaim-confirm").count(), 0, "do not restore a historic confirmation");
      assert.ok(await page.locator(".agent-teams-batch-model").isEnabled());
      // Invalid cross-team data must keep the last good board read-only until recovery.
      wrongTeam = true;
      await page.getByText("Last known state", {exact:true}).waitFor();
      assert.ok(await page.locator(".agent-teams-batch-model").isDisabled());
      assert.equal(await page.locator(".team-lifecycle-actions").count(), 0);
      wrongTeam = false;
      await page.locator(".team-lifecycle-actions").waitFor();
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
      console.log(`PASS: real workbench at ${width}px (newest/older replay, read-only inspection, explicit live return, mismatch/recovery; no writes)`);
    } finally { await page.close(); }
  }
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
