import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const out = "test-results/conversation-find";
await mkdir(out, { recursive: true });
await build({ entryPoints: ["e2e/conversation-find.fixture.tsx"], bundle: true, platform: "browser", format: "iife", outfile: `${out}/fixture.js`, define: { "process.env.NODE_ENV": '"production"' }, jsx: "automatic", logLevel: "warning" });
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((p) => readFile(p, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n") + "\n*{box-sizing:border-box}body{margin:0}";
const server = createServer((req, res) => {
  res.setHeader("Content-Type", req.url === "/fixture.js" ? "text/javascript" : req.url === "/style.css" ? "text/css" : "text/html; charset=utf-8");
  res.end(req.url === "/fixture.js" ? js : req.url === "/style.css" ? css : '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
try {
  for (const width of [320, 390, 1280]) for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 641, colorScheme: theme });
    await pinLocale(page);
    const writes = []; await page.route("**/*", route => { const request=route.request(); if (!request.url().startsWith(`http://127.0.0.1:${server.address().port}/`)) return route.abort(); if(request.method()!=="GET"){writes.push(request.url());return route.abort();} return route.continue(); });
    const errors = []; page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate((theme) => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    const composer = page.getByRole("textbox", { name: "Composer" });
    // Touch/keyboard entry lives in the actual persisted conversation title.
    const trigger = page.getByTestId("conversation-find-trigger");
    await page.getByTestId("session-title-strip").waitFor();
    assert.equal(await trigger.count(), 1, "visible transcript search entry must not require a physical keyboard");
    const target = await trigger.boundingBox();
    assert.ok(target && target.x >= 0 && target.x + target.width <= width);
    if (width < 641) assert.ok(target.width >= 44 && target.height >= 44);
    const names = {en:"Find in conversation","zh-CN":"搜索当前对话","zh-TW":"搜尋目前對話"};
    for (const [locale,label] of Object.entries(names)) {
      await page.evaluate(locale=>window.fixtureSetLocale(locale),locale);
      await page.getByRole("button",{name:label,exact:true}).waitFor();
      if (width < 641) await trigger.tap(); else { await trigger.focus(); await trigger.press("Enter"); }
      const localized = page.getByRole("textbox",{name:label});
      await localized.waitFor();
      assert.equal(await localized.evaluate(el=>document.activeElement===el),true);
      assert.equal(await trigger.getAttribute("aria-expanded"),"true");
      await localized.fill("needle");
      await page.locator(".conversation-find-count").filter({hasText:"1 / 3"}).waitFor();
      await localized.press("Escape");
      await page.getByRole("search").waitFor({state:"detached"});
      assert.equal(await trigger.evaluate(el=>document.activeElement===el),true);
      assert.equal(await trigger.getAttribute("aria-expanded"),"false");
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      // Existing search preserves query on close. Clear without invoking a model.
      await trigger.click(); await localized.fill(""); await localized.press("Escape");
    }
    await page.evaluate(()=>window.fixtureSetLocale("en"));
    await composer.focus(); await page.keyboard.press("Control+f");
    const input = page.getByRole("textbox", { name: "Find in conversation" });
    await input.fill("needle");
    const count = page.locator(".conversation-find-count");
    await count.filter({ hasText: "1 / 3" }).waitFor();
    assert.equal(await page.evaluate(() => CSS.highlights.get("conversation-find").size), 3);
    await input.press("Enter"); await count.filter({ hasText: "2 / 3" }).waitFor();
    await input.press("Shift+Enter"); await count.filter({ hasText: "1 / 3" }).waitFor();
    await input.press("Shift+Enter"); await count.filter({ hasText: "3 / 3" }).waitFor();
    assert.ok(await page.locator(".chat-scroll-container").evaluate((el) => el.scrollTop) > 500);
    await input.fill("in bold text"); await count.filter({ hasText: "1 / 1" }).waitFor();
    await input.fill("[a+b]"); await count.filter({ hasText: "1 / 1" }).waitFor();
    await input.fill("中文"); await count.filter({ hasText: "1 / 1" }).waitFor();
    for (const query of ["not here", "breakstartbreakend", "parentstartparentend", "beforeafter"]) {
      await input.fill(query); await count.filter({ hasText: "0 / 0" }).waitFor();
    }
    await input.fill("nested"); await count.filter({ hasText: "1 / 1" }).waitFor();
    await input.fill("needle");
    await page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
    await count.filter({ hasText: "2 / 4" }).waitFor();
    await page.getByRole("button", { name: "Expand details" }).click();
    await count.filter({ hasText: "2 / 5" }).waitFor();
    await input.press("Enter"); await count.filter({ hasText: "3 / 5" }).waitFor();
    const scrollport = page.locator(".chat-scroll-container");
    const beforeStream = await scrollport.evaluate((el) => el.scrollTop);
    await page.getByRole("button", { name: "Stream update" }).evaluate((el) => el.click());
    await count.filter({ hasText: "3 / 6" }).waitFor();
    assert.equal(await scrollport.evaluate((el) => el.scrollTop), beforeStream);
    await page.getByRole("button", { name: "Unrelated update" }).evaluate((el) => el.click());
    await count.filter({ hasText: "3 / 5" }).waitFor();
    assert.equal(await scrollport.evaluate((el) => el.scrollTop), beforeStream);
    await input.focus(); await input.press("Escape");
    await page.getByRole("search").waitFor({ state: "detached" });
    assert.equal(await composer.evaluate((el) => document.activeElement === el), true);
    assert.equal(await page.evaluate(() => CSS.highlights.has("conversation-find")), false);
    await page.keyboard.press("Meta+f"); await input.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({path:`${out}/${theme}-${width}.png`});
    await page.getByRole("button", { name: "Switch session" }).click();
    await page.getByRole("search").waitFor({ state: "detached" });
    await page.locator("#file-panel").focus(); await page.keyboard.press("Control+f");
    assert.equal(await page.getByRole("search").count(), 0);
    // AppShell keeps ChatWindow mounted behind an inert Scheduled/full-width surface.
    for (const attribute of ["inert", "hidden", "aria-hidden"]) {
      await page.evaluate((attribute) => {
        const chat = document.querySelector(".chat-window");
        const wrapper = document.createElement("div"); wrapper.id = "inactive-chat";
        wrapper.setAttribute(attribute, attribute === "aria-hidden" ? "true" : "");
        chat.before(wrapper); wrapper.append(chat);
        const outside = document.createElement("button"); outside.id = "overlay"; outside.textContent = "Overlay";
        document.body.append(outside); outside.focus();
      }, attribute);
      const prevented = await page.evaluate(() => {
        const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
        document.querySelector("#overlay").dispatchEvent(event); return event.defaultPrevented;
      });
      assert.equal(prevented, false, `${attribute} conversation must not take find`);
      assert.equal(await page.getByRole("search").count(), 0);
      await page.evaluate(() => { const wrapper = document.querySelector("#inactive-chat"); wrapper.replaceWith(wrapper.firstElementChild); document.querySelector("#overlay").remove(); });
    }
    assert.deepEqual(errors, []); assert.deepEqual(writes,[]);
    console.log(`PASS: conversation find ${width}px ${theme}, three locales and existing keyboard/paging/streaming/focus scope`);
    await page.close();
  }
  console.log("PASS: conversation find, light/dark, 320–1280px, shortcuts, ranges, navigation, history, streaming, focus and session reset");
} finally { await browser.close(); await new Promise((resolve) => server.close(resolve)); }
