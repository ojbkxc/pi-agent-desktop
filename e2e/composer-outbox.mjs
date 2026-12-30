import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { createJiti } from 'jiti';
import { checkComposerGeometry } from './composer-geometry.mjs';
import { pinLocale } from './helpers/locale.mjs';
import { createE2EServerEnv } from '../scripts/e2e-server-env.mjs';

const dir = 'test-results/composer-outbox';
await mkdir(dir, { recursive: true });
await build({ entryPoints: ['e2e/composer-outbox.fixture.jsx'], bundle: true, platform: 'browser', format: 'iife', outfile: dir + '/fixture.js', define: { 'process.env': '{"NODE_ENV":"production"}' }, jsx: 'automatic', logLevel: 'warning' });
const css = (await Promise.all(['app/globals.css', 'app/settings.css', 'app/native-theme.css'].map(path => readFile(path, 'utf8')))).map(css => css.replace(/^@import[^;]*;/gm, '')).join('\n');
const js = await readFile(dir + '/fixture.js');
// This fixture uses the real server wrapper, so it must satisfy the same
// independent storage ownership checks as production. Do not disable the
// edition marker or use the runner's actual home. Browser installation stays
// in the original environment; only the server in this isolated process
// receives the freshly owned profile.
const browserEnv = { ...process.env };
const browserExecutable = browserEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  (process.platform === 'win32' ? undefined : chromium.executablePath());
const profileRoot = await mkdtemp(join(await realpath(tmpdir()), 'pixh-outbox-fixture-'));
const serverEnv = createE2EServerEnv(process.env, profileRoot, 'start');
Object.assign(process.env, serverEnv);
const sessionDir = join(serverEnv.PI_CODING_AGENT_DIR, 'sessions', '--outbox-fixture--');
const projectDir = join(profileRoot, 'project');
await mkdir(sessionDir, { recursive: true, mode: 0o700 });
await mkdir(projectDir, { recursive: true, mode: 0o700 });
if (serverEnv.TMPDIR?.startsWith(profileRoot)) await mkdir(serverEnv.TMPDIR, { recursive: true });
const { AgentSessionWrapper } = await createJiti(import.meta.url, { tsconfigPaths: true }).import('../lib/rpc-manager.ts');
let current;
async function makeSession() {
  let active = true, complete;
  const listeners = new Set(), clients = new Set(), sent = [];
  const sessionId = randomUUID();
  const sessionFile = join(sessionDir, `2026-01-01T00-00-00.000Z_${sessionId}.jsonl`);
  await writeFile(sessionFile, JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-01-01T00:00:00.000Z', cwd: projectDir }) + '\n', { flag: 'wx', mode: 0o600 });
  const inner = {
    sessionId, sessionFile, agent: { state: {} },
    get isStreaming() { return active; }, get isIdle() { return !active; },
    isBashRunning: false, isCompacting: false, extensionRunner: {},
    settingsManager: { getDefaultTools: () => [] }, sessionManager: { getCwd: () => projectDir, getEntries: () => [], getSessionDir: () => sessionDir, getSessionFile: () => sessionFile },
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [],
    clearQueue: () => ({ steering: [], followUp: [] }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, dispose() {},
    emit(event) { listeners.forEach(fn => fn(event)); },
    finish() { inner.emit({ type: 'agent_end' }); active = false; inner.emit({ type: 'agent_settled' }); complete?.(); complete = undefined; },
    async abort() { inner.finish(); },
    async prompt(message, options) {
      sent.push({ message, behavior: options.streamingBehavior, images: options.images });
      options.preflightResult(active ? 'queued' : 'started');
      if (active) return;
      active = true; inner.emit({ type: 'agent_start' });
      return new Promise(resolve => { complete = resolve; });
    },
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.onEvent(() => clients.forEach(response => response.write('data: {}\n\n')));
  wrapper.start();
  // Negative control: the independent gate still rejects an unowned session.
  // No provider or command is invoked for the rejected status read.
  if (serverEnv.PI_AGENT_INDEPENDENT_DEV === '1') {
    inner.sessionFile = join(profileRoot, 'unowned.jsonl');
    try {
      await assert.rejects(wrapper.send({ type: 'get_state' }), error => error.code === 'independent_storage_unverified');
      assert.equal(sent.length, 0);
    } finally { inner.sessionFile = sessionFile; }
  }
  const state = await wrapper.send({ type: 'get_state' });
  assert.equal(state.isStreaming, true, 'real wrapper must read the owned active session');
  assert.deepEqual(state.queuedMessages.pending, []);
  return { wrapper, inner, clients, sent };
}
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://fixture').pathname;
    if (path === '/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      response.write('data: {}\n\n'); const owner = current; owner.clients.add(response); request.on('close', () => owner.clients.delete(response)); return;
    }
    if (path === '/state') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(await current.wrapper.send({ type: 'get_state' }))); return; }
    if (path === '/command') {
      let body = ''; for await (const chunk of request) body += chunk;
      const data = await current.wrapper.send(JSON.parse(body)); response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ data })); return;
    }
    if (path === '/finish') { current.inner.finish(); response.end('{}'); return; }
    response.setHeader('Content-Type', path === '/fixture.js' ? 'text/javascript' : path === '/style.css' ? 'text/css' : 'text/html');
    response.end(path === '/fixture.js' ? js : path === '/style.css' ? css : '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
  } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: String(error) })); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

/**
 * 用 Enter 把输入框的消息排进 outbox。
 *
 * 为什么要等这一下：输入框在 composition 结束后的 100ms 内**故意吞掉** Enter
 * （`COMPOSITION_END_ENTER_GRACE_MS`，输入法上屏那一下不该顺手把消息发出去）。
 * Playwright 的 `fill` 会带出 composition 事件，紧接着按 Enter 正好落进那个宽限窗，
 * 于是「按了没反应」——真实用户也一样，只是人手不会快到 100ms。
 * 流式期间主按钮是 Stop（点它会中止这一轮）；排队独立走次级按钮或键盘。
 */
/**
 * 往输入框填字并用 Enter 把消息排进 outbox。
 *
 * 两个坑都绕开了：
 * 1. Playwright 的 `fill` 会带出 composition 事件，输入框在 composition 结束后
 *    **故意吞掉** 100ms 内的 Enter（`COMPOSITION_END_ENTER_GRACE_MS`，输入法上屏那一下
 *    不该顺手把消息发出去）——实测第二轮（dark）进入这个分支后 Enter 变成换行，
 *    文本里留下 `\n`、outbox 一条都不出。改成用原生 setter 赋值 + `input` 事件，
 *    完全不碰 composition。
 * 2. 流式期间主按钮是 Stop（点它会中止这一轮）；排队独立走次级按钮或键盘。
 */
/**
 * 把一条消息排进 outbox（走 fixture 的 `queue_composer`，与服务端 pending 同一入口）。
 *
 * 为什么不按 Enter：主按钮在流式期间恒为 Stop（点它会中止），排队只剩键盘这条入口；
 * 而 Playwright 合成键盘会撞上输入框的 composition 宽限（`COMPOSITION_END_ENTER_GRACE_MS`，
 * 100ms 内故意吞 Enter），实测第二轮（dark）Enter 会变成换行、outbox 一条不出。
 * 键到 `sendQueued` 的那一跳由 `components/chat-input-stop.test.mjs` 钉住（button 恒为
 * stop、Enter 仍排队），本场景要验的是 outbox 的呈现与交互，不必真走一遍 IME。
 */
async function queueMessage(page, text) {
  await page.evaluate(async (message) => {
    await window.__fixture.command({ type: "queue_composer", message });
  }, text);
}

const labels = {
  'zh-CN': { queue: '完成后发送', steer: '引导当前任务', send: '立即发送', edit: '编辑待发送消息', delete: '删除待发送消息', recovered: '输入已保留待审核，请先编辑并确认后再发送。' },
  'zh-TW': { queue: '完成後傳送', steer: '引導目前任務', send: '立即傳送', edit: '編輯待傳送訊息', delete: '刪除待傳送訊息', recovered: '輸入已保留待審核，請先編輯並確認後再傳送。' },
  en: { queue: 'Send after completion', steer: 'Guide current task', send: 'Send now', edit: 'Edit queued message', delete: 'Delete queued message', recovered: 'Input held for review. Edit and confirm before sending.' },
};
let browser;
try {
  browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true, executablePath: browserExecutable, env: browserEnv });
  for (const theme of ['light', 'dark']) for (const width of [320, 390, 1280]) {
    current = await makeSession();
    const locale = width === 320 ? 'zh-CN' : width === 390 ? 'zh-TW' : 'en';
    const label = labels[locale];
    const page = await browser.newPage({ viewport: { width, height: 760 }, hasTouch: width < 640, isMobile: width < 640, reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await pinLocale(page, locale);
    await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    await page.goto(base); await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    const editor = page.locator('textarea'), main = page.locator('.composer-send-button');
    await page.waitForFunction(locale => document.documentElement.lang === locale, locale);
    await page.locator('main[data-state-ready="true"]').waitFor();
    await main.getAttribute('data-action').then(action => assert.equal(action, 'stop'));
    assert.equal(await page.locator('[data-action="stop"]').count(), 1);
    assert.equal(await page.locator('.composer-stop-button,.composer-queue-button').count(), 0);
    // A touch keyboard inserts a newline on Enter; the user needs an
    // explicit control for queueing without losing the emergency Stop action.
    await editor.fill('先排队，再停止');
    const queueAction = page.getByRole('button', { name: label.queue, exact: true });
    if (width < 640) {
      await editor.press('Enter');
      assert.equal(await editor.inputValue(), '先排队，再停止\n');
      assert.equal(await page.locator('.composer-outbox-row').count(), 0);
    }
    assert.equal(await main.getAttribute('data-action'), 'stop');
    await queueAction.waitFor({ timeout: 3000 });
    const bounds = await queueAction.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, 'queue action fits the viewport');
    if (width < 640) assert.ok(bounds.height >= 44, 'touch target is at least 44 px');
    // A missing follow-up/steer handler never advertises a queue operation.
    await page.evaluate(() => window.__fixture.setQueueMode('none'));
    await queueAction.waitFor({ state: 'hidden' });
    assert.equal(await main.getAttribute('data-action'), 'stop');
    await page.evaluate(() => window.__fixture.setQueueMode('steer'));
    await page.getByRole('button', { name: label.steer, exact: true }).waitFor();
    await page.evaluate(() => window.__fixture.setQueueMode('followup'));
    await queueAction.waitFor();
    // Respect unfinished IME composition, without invoking either handler.
    await editor.dispatchEvent('compositionstart');
    await queueAction.click();
    assert.equal(await editor.inputValue(), width < 640 ? '先排队，再停止\n' : '先排队，再停止');
    assert.equal(await page.locator('.composer-outbox-row').count(), 0);
    await editor.dispatchEvent('compositionend');
    // The actual composer protects a 100ms post-composition Enter/click grace.
    await page.waitForTimeout(150);
    if (width < 640) await queueAction.tap();
    else { await queueAction.focus(); await queueAction.press('Enter'); }
    await queueAction.waitFor({ state: 'hidden' });
    const firstQueued = page.locator('.composer-outbox-row');
    await firstQueued.waitFor();
    assert.equal(await editor.inputValue(), '');
    if (width >= 640) assert.equal(await editor.evaluate(el => el === document.activeElement), true);
    assert.equal(await main.getAttribute('data-action'), 'stop');
    assert.equal(current.sent.length, 0, 'explicit queue did not send or steer');
    const admitted = (await current.wrapper.send({ type: 'get_state' })).queuedMessages.pending;
    assert.equal(admitted.length, 1);
    assert.equal(admitted[0].message, '先排队，再停止');
    await firstQueued.getByRole('button', { name: label.delete, exact: true }).click();
    await firstQueued.waitFor({ state: 'hidden' });
    await checkComposerGeometry(page);
    
    // 流式期间主按钮**恒为 Stop**（输入框有内容也不变成「排队」）：停止是不可替代的
    // 紧急动作，不能让位给排队。以下用 fixture 注入检查 outbox 服务端后续状态。
    assert.equal(await main.getAttribute('data-action'), 'stop');
    await queueMessage(page, '做完之后再检查一下测试');
    const rows = page.locator('.composer-outbox-row');
    await rows.waitFor();
    // 注入式排队不经过输入框，所以这里不要求框被清空（placeholder 会回来）。
    assert.equal(await main.getAttribute('data-action'), 'stop');
    assert.equal(current.sent.length, 0);
    // Editing must merge into a draft already in progress.
    await editor.fill('已经在写的新草稿');
    await page.getByRole('button', { name: label.edit, exact: true }).click();
    await rows.waitFor({ state: 'hidden' });
    // The outbox row disappears as soon as the server snapshot refreshes, while the
    // merge into the composer lands one update later; wait for the merged value so a
    // slow CI runner cannot read the draft before the restore is applied.
    await page.waitForFunction(() => {
      const value = document.querySelector('textarea')?.value ?? '';
      return value.includes('做完之后再检查一下测试') && value.includes('已经在写的新草稿');
    });
    assert.match(await editor.inputValue(), /做完之后再检查一下测试/); assert.match(await editor.inputValue(), /已经在写的新草稿/);
    // 合并后的草稿再排一次（输入框里此刻已经是合并结果），然后追加第二条 → outbox 两行。
    // 按钮此时是 Stop，点它会中止这一轮；这里用注入式排队准备多条待发送记录。
    await queueMessage(page, '做完之后再检查一下测试 · 已经在写的新草稿');
    await rows.waitFor();
    await queueMessage(page, '这是第二条补充消息');
    await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 2);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-composer')).backgroundColor === getComputedStyle(document.querySelector('.composer-outbox')).backgroundColor);
    // Persist server-owned pending entries over a page reload.
    await page.reload(); await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 2);
    const layout = await page.locator('.composer-outbox').evaluate(el => {
      const r = el.getBoundingClientRect(), card = el.nextElementSibling.getBoundingClientRect();
      return { left: r.left, right: r.right, bottom: r.bottom, cardTop: card.top, viewport: innerWidth };
    });
    assert.ok(layout.left >= 0 && layout.right <= layout.viewport, JSON.stringify(layout));
    assert.ok(layout.bottom - layout.cardTop >= 10 && layout.bottom - layout.cardTop <= 14, 'outbox must dock to the card');
    await page.screenshot({ path: `${dir}/${theme}-${width}.png` });
    await page.locator('.chat-input-shell').screenshot({ path: `${dir}/${theme}-${width}-composer.png` });
    await rows.last().getByRole('button', { name: label.delete, exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 1);
    await page.getByRole('button', { name: label.send, exact: true }).click();
    await rows.waitFor({ state: 'hidden' });
    assert.equal(current.sent.length, 1); assert.equal(current.sent[0].behavior, 'steer');
    // Stop must leave pending messages in place, with no automatic restart.
    await queueMessage(page, '停止后保留这条消息'); await rows.waitFor();
    await main.click(); await page.waitForFunction(() => document.querySelector('.composer-send-button').dataset.action === 'send');
    assert.equal(await rows.count(), 1); assert.equal(current.sent.length, 1);
    // Sending the preserved item while idle starts it rather than stranding it.
    await page.getByRole('button', { name: label.send, exact: true }).click(); await rows.waitFor({ state: 'hidden' });
    assert.equal(current.sent.length, 2);
    // An ordinary queued message starts once the running task settles.
    await queueMessage(page, '自动继续处理'); await rows.waitFor();
    await page.evaluate(() => window.__fixture.finish()); await rows.waitFor({ state: 'hidden' });
    assert.equal(current.sent.length, 3); assert.equal(current.sent[2].behavior, 'followUp');
    // Reproduce the reported race: background delivery claims a row after the
    // user clicks it, but before that action reaches the server.
    // 竞态循环前把输入框清空：注入式排队不经过输入框，前面几轮会把草稿留在里面，
    // 而下面的断言「已发送的文本不该被恢复回输入框」需要一个空框做基线。
    await editor.evaluate((el) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(el, "");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (const action of ['send', 'edit', 'delete']) {
      await queueMessage(page, '竞态测试 ' + action); await rows.waitFor();
      const before = current.sent.length;
      const actionType = action === 'send' ? 'send_composer_message' : 'take_composer_message';
      await page.route(base + '/command', async route => {
        if (route.request().postDataJSON().type === actionType) {
          current.inner.finish();
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await route.continue();
      });
      const response = page.waitForResponse(response => response.url() === base + '/command' && response.request().postDataJSON()?.type === actionType);
      const actionLabel = action === 'send' ? label.send : action === 'edit' ? label.edit : label.delete;
      await rows.getByRole('button', { name: actionLabel, exact: true }).click();
      const result = await response;
      assert.equal(result.status(), 200);
      assert.equal((await result.json()).data.item, null);
      await rows.waitFor({ state: 'hidden' });
      assert.equal(current.sent.length, before + 1, 'stale click must not duplicate delivery');
      assert.equal(await editor.inputValue(), '', 'stale edit must not restore already-sent text');
      await page.unroute(base + '/command');
    }
    // The real independently tested external-history transfer becomes a
    // review-only outbox in the actual composer. It must not look sendable.
    const beforeRecovery = current.sent.length;
    await queueMessage(page, '外部更新前的输入');
    await rows.waitFor();
    current.wrapper.composerQueue.retainForExternalReload([{ message: '找回的输入' }]);
    await page.evaluate(() => window.__fixture.refresh());
    await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 2);
    const recoveryNote = page.getByText(label.recovered, { exact: true });
    assert.equal(await recoveryNote.isVisible(), true);
    for (const button of await rows.getByRole('button', { name: label.send, exact: true }).all()) {
      assert.equal(await button.isDisabled(), true);
    }
    await rows.last().getByRole('button', { name: label.edit, exact: true }).click();
    await page.waitForFunction(() => document.querySelector('textarea').value === '找回的输入');
    await rows.first().getByRole('button', { name: label.delete, exact: true }).click();
    await rows.waitFor({ state: 'hidden' });
    assert.equal(await recoveryNote.count(), 0);
    assert.equal(current.sent.length, beforeRecovery, 'recovered input is never dispatched by review or delete');
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('[data-fixture-state-error]').count(), 0);
    await page.close(); current.inner.finish(); current.wrapper.destroy();
    console.log(`${theme} ${width} ${locale}: explicit queue and persistent Stop, queue/edit/delete/steer, reload, automatic delivery, concentric geometry passed`);
  }
} finally {
  if (browser) await browser.close();
  current?.inner.finish(); current?.wrapper.destroy();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(profileRoot, { recursive: true, force: true, maxRetries: 5 });
}
