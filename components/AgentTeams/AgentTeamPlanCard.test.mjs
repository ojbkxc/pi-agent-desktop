import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * B3 计划卡组件：收缩态渲染 / 可见性自判断 / Modal 内容 / 批准按钮 disabled / 回调接线。
 *
 * 无 DOM 环境（无 jsdom / testing-library），沿用仓库约定：react-dom/server 断言静态标记，
 * 纯视图 `planModalView` 直接遍历元素树验证 onClick 接线。
 *
 * 断言口径：**验证渲染出的真实文案**（收缩态走真 I18nProvider(en)；纯视图用 tFake 词典把
 * 键翻成人话），**绝不**断言 i18n 键原文——否则 key 一旦补齐/删除，断言就假过或假挂。
 * 每个渲染用例都反查「不得出现 teams.plan. 键前缀」，key 被删也会在这里暴露。
 */

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { AgentTeamPlanCard, planModalView, planStateLabelKey, planStateToneColor, takePlanReviewBaseline, isPlanReviewCurrent, reviewedIdentity } = await jiti.import("./AgentTeamPlanCard.tsx");
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const render = (element) => renderToStaticMarkup(
  React.createElement(I18nProvider, { initialLocale: "en" }, element),
);

/** 纯视图用的假词典：把键翻成可断言的人话，带一个极简 {name} 插值。 */
const FAKE = {
  "teams.plan.title": "Team plan",
  "teams.plan.review": "Review configuration",
  "teams.plan.reviewHint": "Review the roster and tasks before the team runs.",
  "teams.plan.roster": "Members",
  "teams.plan.tasks": "Tasks",
  "teams.plan.noTasks": "No tasks planned yet.",
  "teams.plan.owner": "Owner",
  "teams.plan.unassigned": "Unassigned",
  "teams.plan.assignRequired": "Assign every task before approving.",
  "teams.plan.dependencies": "Depends on",
  "teams.plan.close": "Close",
  "teams.plan.approve": "Approve",
  "teams.plan.approving": "Approving…",
  "teams.plan.stop": "Stop team and main task",
  "teams.plan.stopping": "Stopping team and main task…",
  "teams.plan.memberCount": "{count} members",
  "teams.plan.invalidNames": "Invalid member names: {names}",
  "teams.plan.state.draft": "Draft",
  "teams.plan.state.review_pending": "Awaiting review",
  "teams.plan.state.launching": "Launching",
  "teams.plan.state.running": "Running",
  "teams.plan.state.launch_failed": "Launch failed",
  "teams.plan.state.cancelled": "Cancelled",
  "teams.plan.state.interrupted": "Interrupted",
  "teams.plan.saveBeforeApprove": "Save your changes before approving — otherwise the team launches with the old models.",
  "teams.plan.discardUnsaved": "Discard the unsaved changes?",
  "teams.plan.keepEditing": "Keep editing",
  "teams.plan.discardAndClose": "Discard and close",
  "teams.plan.staleDraft": "The reviewed plan changed; draft preserved.",
  "teams.plan.discardAndReload": "Discard draft and load latest plan",
  "teams.plan.reload": "Reload",
};
function tFake(key, params) {
  let text = FAKE[key] ?? key;
  if (params) for (const [name, value] of Object.entries(params)) text = text.replace(`{${name}}`, String(value));
  return text;
}

function collect(node, pred, out = []) {
  if (node == null || typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  const children = node.props?.children;
  if (children != null) {
    for (const child of Array.isArray(children) ? children : [children]) collect(child, pred, out);
  }
  return out;
}
const byTestId = (tree, id) => collect(tree, (n) => n.props?.["data-testid"] === id)[0];

const member = (over = {}) => ({
  id: "m1", name: "impl", agentType: "general-purpose", prompt: "do it",
  runtime: { providerId: "openai", modelId: "gpt-5" }, ...over,
});
const task = (over = {}) => ({ id: "t1", subject: "build", dependencies: [], ...over });
const view = (over = {}) => ({
  planId: "p-1", sessionId: "s-1", teamName: "demo", incarnationId: "inc-1",
  state: "review_pending", revision: 3,
  leaderRuntime: { providerId: "openai", modelId: "gpt-5" },
  members: [member()], tasks: [task({ ownerId: "m1" })], updatedAt: 0, ...over,
});

test("收缩态：真实渲染出团队名 + 状态 + 成员数 + Review 按钮（非 key 原文）", () => {
  const html = render(React.createElement(AgentTeamPlanCard, { plan: view() }));
  // 结构挂点
  assert.match(html, /data-testid="team-plan-card"/);
  assert.match(html, /data-testid="team-plan-open"/);
  // 四样东西：团队名 / 状态 / 成员数 / Review 按钮
  assert.match(html, /demo/, "团队名");
  assert.match(html, /Team plan/, "标题文案");
  assert.match(html, /Awaiting review/, "状态徽标文案");
  // 单数形态（1 个成员必须说 "1 member"）：复数选择在 lib/i18n/format.ts 的插值层，
  // 消息侧声明 `{plural(count):member:members}`，见 lib/i18n/plural.test.mjs。
  assert.match(html, /1 member\b/, "成员数（count=1 取单数）");
  assert.doesNotMatch(html, /1 members\b/, "1 个成员不得显示复数");
  assert.match(html, /Review configuration/, "Review 按钮文案");
  // 反向：不得把 i18n 键原文漏到界面（key 被删也会在这里暴露）
  assert.doesNotMatch(html, /teams\.plan\./, "不应渲染 i18n 键原文");
});

test("可见性自判断：无 plan / launching / running / cancelled 无 parent → 不渲染", () => {
  for (const plan of [null, view({ state: "launching" }), view({ state: "running" }), view({ state: "cancelled" })]) {
    assert.equal(render(React.createElement(AgentTeamPlanCard, { plan })), "", `hidden: ${plan && plan.state}`);
  }
  for (const state of ["draft", "review_pending", "launch_failed", "interrupted"]) {
    assert.match(render(React.createElement(AgentTeamPlanCard, { plan: view({ state }) })), /data-testid="team-plan-card"/, state);
  }
  assert.match(
    render(React.createElement(AgentTeamPlanCard, { plan: view({ state: "cancelled", parentPlanId: "p-old" }) })),
    /data-testid="team-plan-card"/,
    "带 parentPlanId 的 cancelled 保留",
  );
});

test("Modal 内容：成员名册（含 runtime）+ 任务（owner/依赖）+ 未分配告警", () => {
  const html = renderToStaticMarkup(planModalView(tFake, view({
    members: [member(), member({ id: "m2", name: "qa", runtime: { providerId: "anthropic", modelId: "claude" } })],
    tasks: [
      task({ ownerId: "m1", dependencies: ["t0"] }),
      task({ id: "t2", subject: "ship", ownerId: undefined }),
    ],
  })));
  assert.match(html, /data-testid="team-plan-overlay"/);
  assert.match(html, /role="dialog"/);
  assert.match(html, /data-member-id="m1"/);
  assert.match(html, /data-member-id="m2"/);
  assert.match(html, /openai\/gpt-5/);
  assert.match(html, /anthropic\/claude/);
  assert.match(html, /data-task-id="t1"/);
  assert.match(html, /data-task-id="t2"/);
  assert.match(html, /data-testid="team-plan-unassigned"/, "未分配任务给告警");
  assert.match(html, /Owner/, "owner 标签");
  assert.match(html, /Depends on/, "依赖标签");
  assert.match(html, /2 members/, "成员标题用 memberCount 文案（与可编辑分支同一个 key）");
  assert.match(html, /Tasks/, "任务标题");
  assert.doesNotMatch(html, /teams\.plan\./, "不应渲染 i18n 键原文");
});

test("launch 失败信息与非法成员名渲染成 alert", () => {
  const html = renderToStaticMarkup(planModalView(tFake, view({
    state: "launch_failed",
    launch: { status: "failed", error: "所有成员都派发失败" },
    members: [member({ name: "team-lead" })],
  })));
  assert.match(html, /data-testid="team-plan-launch-error"/);
  assert.match(html, /所有成员都派发失败/);
  assert.match(html, /data-testid="team-plan-invalid-names"/);
  assert.match(html, /Invalid member names: team-lead/);
});

test("批准按钮 disabled = 有未分配任务 / 非法成员名；busy 时禁用且文案切换", () => {
  const enabled = renderToStaticMarkup(planModalView(tFake, view()));
  assert.doesNotMatch(enabled, /data-testid="team-plan-approve"[^>]*disabled/);
  assert.match(enabled, /data-testid="team-plan-approve"/);

  const unassigned = renderToStaticMarkup(planModalView(tFake, view({ tasks: [task({ ownerId: undefined })] })));
  assert.match(unassigned, /data-testid="team-plan-approve"[^>]*disabled/);

  const invalid = renderToStaticMarkup(planModalView(tFake, view({ members: [member({ name: "team-lead" })] })));
  assert.match(invalid, /data-testid="team-plan-approve"[^>]*disabled/);

  const busy = renderToStaticMarkup(planModalView(tFake, view(), { busy: true }));
  assert.match(busy, /data-testid="team-plan-approve"[^>]*disabled/);
  assert.match(busy, /Approving…/, "busy 时按钮文案改为「批准中」");
  assert.doesNotMatch(busy, /teams\.plan\./, "不应渲染 i18n 键原文");
});

test("批准门禁：非 review_pending 拦住；未保存改动不再拦批准；批准失败有提示", () => {
  // draft 等状态批准路由必然 409 → 按钮禁用。
  for (const state of ["draft", "launch_failed", "interrupted"]) {
    const html = renderToStaticMarkup(planModalView(tFake, view({ state })));
    assert.match(html, /data-testid="team-plan-approve"[^>]*disabled/, `${state} 不能批准`);
  }

  // 改了模型但没保存：批准**不再**被拦住 —— 点批准时先自动保存草稿。
  const dirty = renderToStaticMarkup(planModalView(tFake, view(), { editor: false, dirty: true }));
  assert.doesNotMatch(dirty, /data-testid="team-plan-approve"[^>]*disabled/, "dirty 不拦批准");
  assert.equal(byTestId(planModalView(tFake, view(), { editor: false, dirty: true }), "team-plan-unsaved"), undefined,
    "旧的「先保存再批准」告警已移除");

  // 批准失败的原因必须显示出来（调用方丢返回值也不静默）。
  const failed = renderToStaticMarkup(planModalView(tFake, view(), { approveError: "投递失败：找不到 lead 会话" }));
  assert.match(failed, /data-testid="team-plan-approve-error"/);
  assert.match(failed, /找不到 lead 会话/);
});

test("回调接线：启用时点批准触发 onApprove、点关闭触发 onClose；禁用时批准无 onClick", () => {
  let approved = 0;
  let closed = 0;
  const tree = planModalView(tFake, view(), { onApprove: () => { approved += 1; }, onClose: () => { closed += 1; } });
  const approve = byTestId(tree, "team-plan-approve");
  const close = byTestId(tree, "team-plan-close");
  assert.equal(typeof approve.props.onClick, "function");
  approve.props.onClick();
  assert.equal(approved, 1);
  close.props.onClick();
  assert.equal(closed, 1);

  // disabled 时批准按钮不挂 onClick，点了也不会触发。
  const disabledTree = planModalView(tFake, view({ tasks: [task({ ownerId: undefined })] }), { onApprove: () => { approved += 1; } });
  const disabledApprove = byTestId(disabledTree, "team-plan-approve");
  assert.equal(disabledApprove.props.disabled, true);
  assert.equal(disabledApprove.props.onClick, undefined, "禁用按钮不接回调");
  assert.equal(approved, 1, "未再增加");
});

test("停止按钮（cc-haha team-plan-stop 移植）：canStop=Boolean(plan.parentPlanId)", () => {
  const calls = [];
  const tree = planModalView(tFake, view({ parentPlanId: "p-old" }), {
    onStop: () => calls.push("stop"),
    onClose: () => calls.push("close"),
  });
  const stop = byTestId(tree, "team-plan-stop");
  assert.ok(stop, "带 parentPlanId 时显示停止按钮");
  assert.equal(stop.props.children, "Stop team and main task", "文案非 key 原文");
  stop.props.onClick();
  assert.deepEqual(calls, ["stop"], "点击调 onStop（停 lead 生成），不误触 close");

  // 无 parentPlanId：不显示（普通计划不提供停止入口）。
  const noParent = planModalView(tFake, view(), { onStop: () => calls.push("stop") });
  assert.equal(byTestId(noParent, "team-plan-stop"), undefined, "无 parentPlanId 不显示");

  // 缺 onStop 回调：按「缺省回调不出现按钮」的既有口径隐藏。
  const noCallback = planModalView(tFake, view({ parentPlanId: "p-old" }));
  assert.equal(byTestId(noCallback, "team-plan-stop"), undefined, "缺 onStop 不显示");
});

test("停止按钮 stopping 态：文案切换 + 禁用 + 点击不触发", () => {
  const calls = [];
  const stopping = planModalView(tFake, view({ parentPlanId: "p-old" }), {
    onStop: () => calls.push("stop"),
    stopping: true,
  });
  const stop = byTestId(stopping, "team-plan-stop");
  assert.equal(stop.props.children, "Stopping team and main task…", "进行态文案");
  assert.equal(stop.props.disabled, true, "进行中禁用防重复点击");
  assert.equal(stop.props.onClick, undefined, "禁用不接回调");
  stop.props.onClick?.();
  assert.deepEqual(calls, [], "stopping 态点击被拒");
});

// 覆盖层修复：overlay 的 z-index 必须是令牌而非 literal 60。卡片挂在聊天列，不在
// `.scheduled-view` 的 z 30 上下文里；60 < 顶栏 --z-chrome=90，会让 backdrop 与对话框
// 顶带被顶栏盖住，aria-modal 期间顶栏仍可点。改 --z-modal 即与全局对话框同层。
test("overlay 用 --z-modal 令牌（不是 literal 60，不得掉到顶栏 90 之下）", () => {
  const html = renderToStaticMarkup(planModalView(tFake, view()));
  assert.match(html, /data-testid="team-plan-overlay"/);
  assert.match(html, /z-index:var\(--z-modal\)/, "必须用层叠令牌");
  assert.doesNotMatch(html, /z-index:60\b/, "literal 60 会掉到顶栏之下");
  assert.match(html, /aria-modal="true"/, "模态语义保留");
});

// 宽度：弹框与输入框等宽，跟随聊天内容列实际宽度（--chat-content-region-width，
// ChatWindow 用 ResizeObserver 写入）；聊天列窄时同步收窄，宽于上限时取
// --chat-content-max-width。**兜底必须是真实像素**：region 变量只在 ChatWindow 挂载时
// 写入，别的页面拿到 fallback，旧写法 `var(..., 100%)` 会让弹框铺满整屏（用户截图）。
test("dialog 宽度与输入框等宽：跟随聊天内容列，缺失 region 变量时回落到 820px 像素上限", async () => {
  const { readFile } = await jiti.import("node:fs/promises");
  const source = (await readFile(new URL("./AgentTeamPlanCard.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(
    source,
    /width: "min\(var\(--chat-content-max-width, 820px\), var\(--chat-content-region-width, 820px\), 100%\)"/,
    "与输入框同一公式，且 region 缺失时回落到 820px 而不是 100%",
  );
  assert.match(source, /--chat-content-region-width/, "宽度跟随聊天内容列");
  assert.doesNotMatch(source, /var\(--chat-content-region-width, 100%\)/, "region 缺失不得回落到 100%（会铺满整屏）");
  assert.doesNotMatch(source, /720px/, "不得再用 720 固定封顶");
  assert.match(source, /className="team-plan-dialog"/, "弹框挂载容器查询/换行规则的类名");
  assert.match(source, /overflowWrap: "anywhere"/, "长文本可断行，防撑宽弹框");
  // 小窗口（<480px 视口）不溢出、内容可滚：border-box + maxWidth 100%。
  assert.match(source, /boxSizing: "border-box"/, "padding 不吃宽");
  assert.match(source, /maxWidth: "100%"/);
  // 滚动在**内容区**，不在面板本身：面板整体 overflow:auto 时底部那排「关闭 / 批准 / 停止」
  // 会跟着内容滚走（用户报的「按钮要一直固定在下面」）。
  assert.match(source, /dialogScroll: \{[^}]*overflowY: "auto"/, "内容区自己滚");
  assert.match(source, /dialogScroll: \{[^}]*minHeight: 0/, "flex 子项要能真正收缩才出滚动条");
  assert.match(source, /maxHeight: "min\(78vh, 640px\)"/, "面板整体仍然限高");
  assert.match(source, /footer: \{[^}]*flexShrink: 0/, "footer 常驻底部，不被内容挤走");
  assert.match(source, /data-testid="team-plan-scroll"/, "滚动区真的在 DOM 里");
  // 关闭 / 批准 / 停止必须在滚动区之外——否则「固定」只是视觉上的巧合。
  const scrollOpen = source.indexOf('data-testid="team-plan-scroll"');
  const footerAt = source.indexOf("style={S.footer}");
  const closeAt = source.indexOf('data-testid="team-plan-close"');
  assert.ok(scrollOpen > 0 && footerAt > scrollOpen, "footer 在滚动区之后");
  assert.ok(closeAt > footerAt, "关闭按钮在 footer 里（滚动区外）");
  assert.match(source, /overscrollBehavior: "contain"/, "滚到底不带动背后的聊天列");
  assert.match(source, /padding: "clamp\(10px, 2\.5vw, 16px\)"/, "窄窗口内边距收一档");
});

// 收缩态卡片本身不写死宽度：宽度归外层 ChatWindow wrapper 管，卡片只保证「容器多窄都不溢出」，
// 且「查看配置」永远不会被长团队名挤掉。
test("收缩态卡片：width/minWidth/boxSizing 可收缩，「查看配置」不被挤掉", async () => {
  const { readFile } = await jiti.import("node:fs/promises");
  const source = (await readFile(new URL("./AgentTeamPlanCard.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const bar = source.match(/bar: \{[\s\S]*?\n  \},/)?.[0] ?? "";
  assert.match(bar, /width: "100%"/, "按容器宽铺满，由外层决定上限");
  assert.match(bar, /maxWidth: "100%"/);
  assert.match(bar, /minWidth: 0/, "作为 flex/grid 子项时可收缩，长文本不顶出聊天列");
  assert.match(bar, /boxSizing: "border-box"/, "padding 不额外吃宽");
  assert.doesNotMatch(bar, /\bwidth: \d+/, "收缩态不写死宽度（避免与外层 wrapper 打架）");
  const review = source.match(/review: \{[\s\S]*?\n  \},/)?.[0] ?? "";
  assert.match(review, /flexShrink: 0/, "「查看配置」按钮不被长团队名挤掉");
  assert.match(review, /whiteSpace: "nowrap"/);
  const meta = source.match(/meta: \{[\s\S]*?\n  \},/)?.[0] ?? "";
  assert.match(meta, /flexWrap: "wrap"/, "窄容器里徽标/成员数换行而不是溢出");
  // 长团队名省略 + 卡片错误文本换行。
  assert.match(source, /textOverflow: "ellipsis"/);
  assert.match(source, /title=\{visiblePlan\.teamName\}/);
  assert.match(source, /title=\{error\}/, "长错误文本换行 + 悬停看全文");
});

test("状态标签键与徽标色覆盖四态（纯函数输出）", () => {
  assert.equal(planStateLabelKey("review_pending"), "teams.plan.state.review_pending");
  assert.equal(planStateToneColor("review_pending"), "var(--accent)");
  assert.equal(planStateToneColor("launch_failed"), "var(--danger)");
  assert.equal(planStateToneColor("draft"), "var(--text-muted)");
});

// ── interaction.md P1：dirty 时 Esc / 遮罩 / Close 不能静默丢草稿 ──────────────
test("dirty 时关闭路径走 requestClose（遮罩 / Close / Esc 同一条），不再直接 onClose", async () => {
  const { readFile } = await jiti.import("node:fs/promises");
  const source = (await readFile(new URL("./AgentTeamPlanCard.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  // 遮罩与 Close 都接 requestClose（dirty 时进二次确认）；旧实现是 onClick={options.onClose}。
  assert.match(source, /data-testid="team-plan-overlay" onClick=\{requestClose\}/, "遮罩走 requestClose");
  assert.match(source, /data-testid="team-plan-close" style=\{S\.ghost\} onClick=\{requestClose\}/, "Close 走 requestClose");
  // Esc 由共享模态 hook 接管（capture 段 preventDefault + stopPropagation），不再是
  // 原来的 document 冒泡监听直接把 setOpen(false)。
  assert.match(source, /useModalDismiss<HTMLDivElement>\(requestClose, open\)/);
  assert.doesNotMatch(source, /document\.addEventListener\("keydown", onKey\)/, "不得留旧的 Esc 冒泡监听");
  // requestClose：确认态再按一次 = 撤销这次关闭（不是放弃草稿）；busy / 非 dirty 直接关；
  // dirty（且不在 busy）进二次确认。
  // 旧写法 `if (busy) return` 会让 Esc / 遮罩在批准在途时「点了没反应」（用户反馈的死路）。
  assert.doesNotMatch(source, /if \(busy\) return;/, "busy 不再吞掉关闭请求");
  assert.match(
    source,
    /if \(discardPrompt\) \{\s*\n\s*setDiscardPrompt\(false\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*if \(busy \|\| !dirty\) \{\s*\n\s*setOpen\(false\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*discardOriginRef\.current = document\.activeElement instanceof HTMLElement \? document\.activeElement : null;\s*setDiscardPrompt\(true\);/,
    "确认态撤销 → busy/非 dirty 直接关 → 否则进二次确认",
  );
  // busy 时 Close 按钮不再变灰（否则只有 Esc/遮罩能关，两个入口行为还不一致）。
  assert.match(source, /disabled=\{options\.closeDisabled \?\? false\}/, "Close 由调用方决定是否禁用");
  assert.doesNotMatch(source, /disabled=\{options\.closeDisabled \?\? options\.busy\}/);
});

// 停止按钮「正在停止…」必须能复位：旧实现只 set 不 clear，abort 没带来计划状态变化时
// 按钮永远卡住，第二次点不动。
test("停止态复位：planId/state 变化、弹框关闭、15s 兜底三条路径", async () => {
  const { readFile } = await jiti.import("node:fs/promises");
  const source = (await readFile(new URL("./AgentTeamPlanCard.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(source, /setStoppingPlanId\(review\.plan\.planId\)/, "点击时记录 planId");
  // 计划换了一条 / 状态真的流转 → 复位（依赖 planId+state 的 key，不是 plan 对象身份）。
  assert.match(source, /const stoppingResetKey = `\$\{plan\?\.planId \?\? ""\}:\$\{plan\?\.state \?\? ""\}`/);
  assert.match(source, /useEffect\(\(\) => \{\s*\n\s*setStoppingPlanId\(null\);\s*\n\s*\}, \[stoppingResetKey\]\)/, "planId/state 变化复位");
  // 弹框关闭 → 复位（重新打开是一次新操作）。
  assert.match(source, /if \(!open\) \{[\s\S]*?setStoppingPlanId\(null\);[\s\S]*?\}, \[open\]\)/, "关闭弹框复位");
  // 请求没落地时按钮必须自己活过来。
  assert.match(source, /setTimeout\(\(\) => setStoppingPlanId\(null\), 15_000\)/, "15s 兜底复位");
});

// 告警区集中到弹框顶部：启动失败 → 非法成员名 → 未分配任务 → 批准失败。
test("告警区顺序：launch error → invalid names → 未分配 → approve error，都在正文之前", () => {
  const html = renderToStaticMarkup(planModalView(tFake, view({
    state: "launch_failed",
    launch: { status: "failed", error: "所有成员都派发失败" },
    members: [member({ name: "team-lead" })],
    tasks: [task({ ownerId: undefined })],
  }), { approveError: "投递失败" }));
  const at = (id) => html.indexOf(`data-testid="${id}"`);
  assert.ok(at("team-plan-launch-error") >= 0, "启动失败可见");
  assert.ok(at("team-plan-invalid-names") >= 0, "非法成员名可见");
  assert.ok(at("team-plan-unassigned-summary") >= 0, "未分配任务给出汇总告警");
  assert.ok(at("team-plan-approve-error") >= 0, "批准失败可见");
  assert.ok(at("team-plan-launch-error") < at("team-plan-invalid-names"), "严重度递减：启动失败在前");
  assert.ok(at("team-plan-invalid-names") < at("team-plan-unassigned-summary"));
  assert.ok(at("team-plan-unassigned-summary") < at("team-plan-approve-error"));
  // 全部集中在正文（只读名册）之前，用户不用滚到底部才发现不能批准。
  assert.ok(at("team-plan-approve-error") < html.indexOf('data-member-id="m1"'), "告警区在名册之前");
  // 同一条未分配任务：汇总一条 + 行内一条，不再重复成「负责人: 未分配 + 告警」两遍同样的话。
  const ownerLines = html.match(/Owner: Unassigned/g) ?? [];
  assert.equal(ownerLines.length, 1, "行内负责人行只出现一次");
});

// 只读名册与可编辑名册的成员数文案必须同一个 key（teams.plan.memberCount），
// 否则两个分支一个显示「成员 (2)」、一个显示「2 名成员」。
test("成员数文案统一走 teams.plan.memberCount（只读 / 可编辑两个分支）", async () => {
  const { readFile } = await jiti.import("node:fs/promises");
  const card = (await readFile(new URL("./AgentTeamPlanCard.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const editor = (await readFile(new URL("./PlanEditor.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.doesNotMatch(card, /t\("teams\.plan\.roster"\)\s*\(\{plan\.members\.length\}\)/, "只读分支不再手拼 (count)");
  assert.match(card, /t\("teams\.plan\.memberCount", \{ count: plan\.members\.length \}\)/, "只读分支用 memberCount");
  assert.match(editor, /t\("teams\.plan\.memberCount", \{ count: plan\.members\.length \}\)/, "可编辑分支用同一个 key");
  const html = renderToStaticMarkup(planModalView(tFake, view()));
  assert.match(html, /1 members/, "渲染出真实文案而不是 key");
  assert.doesNotMatch(html, /teams\.plan\./);
});

test("二次确认行：dirty+discardPrompt 时出现，取消留在卡片、确认才真关", () => {
  let cancelDiscard = 0;
  let discard = 0;
  const tree = planModalView(tFake, view(), {
    dirty: true,
    discardPrompt: true,
    onDiscard: () => { discard += 1; },
    onCancelDiscard: () => { cancelDiscard += 1; },
  });
  const prompt = byTestId(tree, "team-plan-discard-prompt");
  assert.ok(prompt, "确认行必须出现");
  const footer = byTestId(tree, "team-plan-decision-footer");
  assert.ok(byTestId(footer, "team-plan-discard-prompt"), "确认固定在 footer");
  assert.equal(byTestId(byTestId(tree, "team-plan-scroll"), "team-plan-discard-prompt"), undefined, "确认不得藏在滚动内容");
  assert.equal(byTestId(tree, "team-plan-approve"), undefined, "决定退出未完成前不可批准");
  assert.equal(byTestId(tree, "team-plan-stop"), undefined, "决定退出未完成前不可执行其它动作");
  // 二次确认态下不再叠加旧的「先保存再批准」常驻告警（该告警已整体移除）。
  assert.equal(byTestId(tree, "team-plan-unsaved"), undefined);
  byTestId(tree, "team-plan-discard-cancel").props.onClick();
  assert.equal(cancelDiscard, 1, "取消只退出确认，不关卡片");
  byTestId(tree, "team-plan-discard-confirm").props.onClick();
  assert.equal(discard, 1, "确认才丢弃并关闭");

  // 非 dirty / 未进确认态：不渲染确认行。
  assert.equal(byTestId(planModalView(tFake, view()), "team-plan-discard-prompt"), undefined);
});

test("i18n：新增的丢弃确认键不得漏成原文（三语由 fix-shared-css 落库）", () => {
  const html = renderToStaticMarkup(planModalView(tFake, view(), { dirty: true, discardPrompt: true }));
  assert.doesNotMatch(html, /teams\.plan\.discard/, "确认文案必须走 i18n");
  assert.match(html, /Discard the unsaved changes\?/);
});

test("editable 路径：传 editor 才渲染可编辑区，且 draft / review_pending 才允许保存", async () => {
  // PlanEditor 需要 useModelCatalog 等 hook，SSR 渲染会真的发请求；这里只断言卡片
  // 把 `editor: true` 传进了纯视图（分叉点），PlanEditor 自己的纯函数有独立单测。
  const { planModalView: viewFn } = await jiti.import("./AgentTeamPlanCard.tsx");
  assert.equal(typeof viewFn, "function");

  // 不传 editor → 退回只读名册（既有静态断言不变）。
  const readOnly = renderToStaticMarkup(planModalView(tFake, view()));
  assert.doesNotMatch(readOnly, /data-testid="team-plan-editor"/);

  // 主组件始终传 editor: true（可编辑弹框是默认形态）。
  const fs = await jiti.import("node:fs");
  const source = fs.readFileSync(new URL("./AgentTeamPlanCard.tsx", import.meta.url), "utf8");
  assert.match(source, /editor: true/, "主组件必须把可编辑区打开");
  assert.match(source, /const onDraftChange = useCallback\(\(edits: PlanEdits \| null\) => \{ editsRef\.current = edits; \}, \[\]\)/, "编辑器 diff 上报到卡片（批准时先保存）");
  assert.match(source, /onApprove\?\.\(editsRef\.current, reviewedIdentity\(review\.plan\)\)/, "批准携带 diff 与审阅身份");
  assert.match(source, /saving=\{options\.saving \?\? false\}/, "saving 一路传到可编辑区");
  assert.match(source, /!options\.stale && !options\.conflict/, "conflict 禁用可编辑区");
  assert.match(source, /cwd=\{options\.cwd \?\? null\}/, "cwd 一路传到可编辑区（agent 预设目录）");
});

test("review baseline clones full plan/default and rejects every changed scope, revision, roster or model", () => {
  const original = view();
  const baseline = takePlanReviewBaseline(original, "provider/default");
  assert.deepEqual(reviewedIdentity(baseline.plan), {teamName:"demo",sessionId:"s-1",planId:"p-1",incarnationId:"inc-1",revision:3});
  assert.equal(isPlanReviewCurrent(baseline, structuredClone(original), "provider/default"), true);
  for (const change of [
    { revision: 4 }, { planId: "p2" }, { incarnationId: "new" }, { sessionId: "s2" },
    { teamName: "other" }, { parentPlanId: "p-parent" }, { state: "running" },
    { members: [] }, { tasks: [task({ ownerId: "m2" })] },
    { leaderRuntime: { providerId: "other", modelId: "new" } },
  ]) assert.equal(isPlanReviewCurrent(baseline, {...original, ...change}, "provider/default"), false, JSON.stringify(change));
  assert.equal(isPlanReviewCurrent(baseline, null, "provider/default"), false);
  assert.equal(isPlanReviewCurrent(baseline, original, "provider/new"), false);
  original.members[0].runtime.modelId = "changed";
  assert.notEqual(baseline.plan.members[0].runtime.modelId, "changed");
  assert.equal(isPlanReviewCurrent(baseline, original, "provider/default"), false);
});

test("stale or conflicting review cannot approve or stop and shows explicit discard/reload", () => {
  let approved=0, reloaded=0, stopped=0, refreshed=0;
  const options={onApprove:()=>approved++,onReload:()=>reloaded++,onStop:()=>stopped++,onRefresh:()=>refreshed++};
  const staleTree=planModalView(tFake, view({parentPlanId:"parent"}), {...options, stale:true, canReload:true});
  const approve=byTestId(staleTree,"team-plan-approve");
  assert.equal(approve.props.disabled,true);
  assert.equal(approve.props.onClick,undefined);
  assert.equal(byTestId(staleTree,"team-plan-stop"),undefined);
  assert.ok(byTestId(staleTree,"team-plan-conflict"));
  byTestId(staleTree,"team-plan-reload-draft").props.onClick();
  assert.equal(reloaded,1);
  const conflictTree=planModalView(tFake,view(),{...options,conflict:true,canReload:false});
  assert.equal(byTestId(conflictTree,"team-plan-approve").props.disabled,true);
  assert.equal(byTestId(conflictTree,"team-plan-reload-draft").props.disabled,true);
  byTestId(conflictTree,"team-plan-refresh-latest").props.onClick();
  assert.equal(refreshed,1);
  assert.equal(approved,0);
  assert.equal(stopped,0);
});

test("diff remains scoped to original draft; never overwrites concurrently changed untouched member", async () => {
  const {draftFromPlan,diffPlanEdits}=await jiti.import("./PlanEditor.tsx");
  const original=view({members:[
    member({id:"m1",runtime:{providerId:"unknown",modelId:"unknown"}}),
    member({id:"m2",name:"qa",runtime:{providerId:"openai",modelId:"old"}})
  ]});
  const baseline=takePlanReviewBaseline(original,"openai/default");
  const draft=draftFromPlan(baseline.plan,baseline.defaultModelRef);
  draft.members.m1.modelRef="openai/explicit";
  const newer=structuredClone(original);
  newer.revision++;
  newer.members[1].runtime.modelId="updated";
  assert.deepEqual(diffPlanEdits(baseline.plan,draft,baseline.defaultModelRef),{
    members:[{id:"m1",runtime:{providerId:"openai",modelId:"explicit"}}],tasks:[]
  });
  assert.equal(isPlanReviewCurrent(baseline,newer,"openai/default"),false);
  assert.equal(diffPlanEdits(newer,draft,"openai/default").members.length,2,"old unsafe rebase would overwrite m2");
});
