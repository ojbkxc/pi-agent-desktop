import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * 团队运行时控件组件（cc-haha AgentTeamsRuntimeControls 移植）：
 * 渲染门（readOnly / scope 不全 / 无数据）、状态徽标、暂停/恢复按钮的显隐与文案、
 * partial 的 Retry 与错误列表。fetch 换桩预填 store 后 renderToStaticMarkup。
 */
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { AgentTeamsRuntimeControls, memberStatusKey, statePresentation, runTeamPause, teamRuntimeControl, resetTeamRuntimeControlForTest } =
  await jiti.import("./AgentTeamsRuntimeControls.tsx");
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const TEAM = {
  name: "demo",
  leadSessionId: "sess-lead",
  incarnationId: "inc-1",
  description: "",
  createdAt: "2026-11-15T00:00:00.000Z",
  status: "running",
  id: "demo",
};

const VIEW = (over = {}) => ({
  schemaVersion: 1,
  teamName: "demo",
  leadSessionId: "sess-lead",
  incarnationId: "inc-1",
  revision: 1,
  epoch: 0,
  status: "running",
  updatedAt: 0,
  members: [
    { agentId: "m-lead", sessionId: "sess-lead", name: "team-lead", status: "running" },
    { agentId: "m-impl", sessionId: "sess-impl", name: "impl", status: "running" },
  ],
  resumeEligibleCount: 0,
  ...over,
});

const render = (element) => renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: "en" }, element));

/** fetch 桩：GET 返回给定视图。 */
function stubView(view) {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => Promise.resolve(new Response(JSON.stringify(view), { status: 200 }));
  return { restore: () => { globalThis.fetch = previous; } };
}

const SCOPE = { teamName: "demo", leadSessionId: "sess-lead", incarnationId: "inc-1" };

async function loadView(view) {
  const stub = stubView(view);
  try {
    await teamRuntimeControl.refresh(SCOPE);
  } finally {
    stub.restore();
  }
}

test.beforeEach(() => {
  resetTeamRuntimeControlForTest();
});

test("渲染门：readOnly / scope 不全 / 无数据 ⇒ 不渲染", () => {
  assert.equal(render(React.createElement(AgentTeamsRuntimeControls, { team: TEAM, readOnly: true })), "", "readOnly 不渲染");
  assert.equal(
    render(React.createElement(AgentTeamsRuntimeControls, { team: { ...TEAM, leadSessionId: null } })),
    "",
    "scope 缺 leadSessionId 不渲染",
  );
  assert.equal(render(React.createElement(AgentTeamsRuntimeControls, { team: null })), "", "无团队不渲染");
  // Valid identity but no view: truthful loading state and read-only check only.
  const loading = render(React.createElement(AgentTeamsRuntimeControls, { team: TEAM }));
  assert.match(loading,/Checking team state/);
  assert.match(loading,/runtime-check-status/);
  assert.doesNotMatch(loading,/runtime-pause|runtime-resume/);
});

test("running：状态徽标 + 可恢复数 + 暂停按钮（无恢复按钮）", async () => {
  await loadView(VIEW());
  const html = render(React.createElement(AgentTeamsRuntimeControls, { team: TEAM, onAbort: () => {} }));
  assert.match(html, /data-testid="agent-teams-runtime-controls"/);
  assert.match(html, /data-testid="runtime-state"/);
  assert.match(html, /Running/, "运行中徽标");
  assert.match(html, /0 members can resume/, "可恢复数");
  assert.match(html, /data-testid="runtime-pause"/, "暂停按钮显示");
  assert.match(html, /Pause team/);
  assert.doesNotMatch(html, /data-testid="runtime-resume"/, "running 无恢复按钮");
  assert.doesNotMatch(html, /teams\.runtime\./, "不渲染 i18n 键原文");
});

test("paused：暂停按钮消失、恢复按钮出现、成员状态如实", async () => {
  await loadView(VIEW({
    status: "paused",
    revision: 2,
    resumeEligibleCount: 1,
    members: [
      { agentId: "m-lead", sessionId: "sess-lead", name: "team-lead", status: "running" },
      { agentId: "m-impl", sessionId: "sess-impl", name: "impl", status: "paused" },
    ],
  }));
  const html = render(React.createElement(AgentTeamsRuntimeControls, { team: TEAM, onAbort: () => {} }));
  assert.doesNotMatch(html, /data-testid="runtime-pause"/, "已暂停无暂停按钮");
  assert.match(html, /data-testid="runtime-resume"/);
  assert.match(html, /Resume team/, "恢复按钮文案（partial 才是 Retry）");
  assert.match(html, /impl · paused/, "成员状态");
  assert.match(html, /team-lead · running/);
});

test("partial：Retry 文案 + 错误列表（含 member error）", async () => {
  await loadView(VIEW({
    status: "partial",
    revision: 2, partialOperation: "resume", resumeBlocked: false,
    error: "部分成员未确认停止",
    members: [{ agentId: "m-impl", sessionId: "sess-impl", name: "impl", status: "paused", error: "host.stop 爆了" }],
  }));
  const html = render(React.createElement(AgentTeamsRuntimeControls, { team: TEAM, onAbort: () => {} }));
  assert.match(html, /Retry resume/, "partial 用 Retry 文案");
  assert.match(html, /data-testid="runtime-errors"/);
  assert.match(html, /部分成员未确认停止/);
  assert.match(html, /impl: host\.stop 爆了/, "成员错误带名字");
});

test("无 onAbort：精确团队暂停仍可用", async () => {
  await loadView(VIEW());
  const html = render(React.createElement(AgentTeamsRuntimeControls, { team: TEAM }));
  assert.match(html, /data-testid="runtime-pause"/);
});

test("纯函数：memberStatusKey 与 statePresentation 的状态映射", () => {
  assert.equal(memberStatusKey("running"), "teams.runtime.member.running");
  assert.equal(memberStatusKey("failed"), "teams.runtime.member.failed");
  const view = VIEW();
  assert.equal(statePresentation(view, true, false).key, "teams.runtime.pausing", "请求态优先");
  assert.equal(statePresentation(view, false, true).key, "teams.runtime.resuming");
  assert.equal(statePresentation(VIEW({ status: "paused" }), false, false).key, "teams.runtime.paused");
  assert.equal(statePresentation(VIEW({ status: "partial" }), false, false).key, "teams.runtime.partial");
  assert.equal(statePresentation(VIEW({ status: "running" }), false, false).key, "teams.runtime.running");
});

// T10：成员编辑入口（onEditMembers）——paused 才可点，running 禁用并给暂停提示。
test("编辑成员入口：paused 可点（按钮可见、非 disabled）", async () => {
  await loadView(VIEW({ status: "paused", revision: 2 }));
  const html = render(React.createElement(AgentTeamsRuntimeControls, {
    team: TEAM, onAbort: () => {}, onEditMembers: () => {},
  }));
  assert.match(html, /data-testid="runtime-edit-members"/, "按钮出现");
  assert.match(html, /class="agent-teams-runtime-edit-members agent-teams-runtime-action"/, "约定 class 名");
  assert.match(html, /Edit members/, "文案走 i18n");
  assert.doesNotMatch(html, /data-testid="runtime-edit-members"[^>]*disabled/, "paused 时可点");
  assert.doesNotMatch(html, /Pause the team to edit members/, "paused 不显示暂停提示");
  assert.doesNotMatch(html, /teams\.runtime\./, "不渲染 i18n 键原文");
});

test("编辑成员入口：running 禁用并提示先暂停（disabled = status !== paused）", async () => {
  await loadView(VIEW({ status: "running", revision: 1 }));
  const html = render(React.createElement(AgentTeamsRuntimeControls, {
    team: TEAM, onAbort: () => {}, onEditMembers: () => {},
  }));
  assert.match(html, /data-testid="runtime-edit-members"/, "按钮仍可见");
  assert.match(html, /data-testid="runtime-edit-members"[^>]*disabled/, "running 时禁用");
  assert.match(html, /Pause the team to edit members/, "禁用时给暂停提示");
  assert.doesNotMatch(html, /teams\.runtime\./, "不渲染 i18n 键原文");
});

test("编辑成员入口：缺省 onEditMembers 时不渲染按钮（保持既有契约）", async () => {
  await loadView(VIEW());
  const html = render(React.createElement(AgentTeamsRuntimeControls, { team: TEAM, onAbort: () => {} }));
  assert.doesNotMatch(html, /data-testid="runtime-edit-members"/);
  assert.doesNotMatch(html, /agent-teams-runtime-edit-members/);
});

// 组件点击无法在无 DOM 环境断言，故组件与测试共用 runTeamPause 编排：
// 只要它 mark + 真正 pause，组件就必然发出服务端 pause。
test("runTeamPause：进入请求态 → 精确 POST pause，不触发其他聊天 abort", async () => {
  const calls = [];
  const control = {
    markPauseRequested: (scope) => calls.push(`mark:${scope.teamName}`),
    pause: async (scope) => { calls.push(`pause:${scope.teamName}`); return VIEW({ status: "paused", revision: 2 }); },
  };
  await runTeamPause(SCOPE, control, () => calls.push("abort"));
  assert.deepEqual(calls, ["mark:demo", "pause:demo"]);

  // 服务端 pause 失败时编排要把错误抛回，供组件复位 busy。
  const failing = {
    markPauseRequested: () => {},
    pause: async () => { throw new Error("pause failed"); },
  };
  await assert.rejects(() => runTeamPause(SCOPE, failing), /pause failed/);
});

test("读取失败后不显示旧暂停态、运行中或任何操作，只显示真实错误", async (t) => {
  await loadView(VIEW({ status: "paused", revision: 2 }));
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "repair runtime-control.json" }), { status: 409 });
  await teamRuntimeControl.refresh(SCOPE);
  const html = render(React.createElement(AgentTeamsRuntimeControls, {
    team: TEAM, onAbort: () => {}, onEditMembers: () => {},
  }));
  assert.match(html, /role="alert"/);
  assert.match(html, /repair runtime-control.json/);
  assert.match(html, /runtime-check-status/);
  assert.match(html, /State unavailable/);
  assert.doesNotMatch(html, /data-testid="runtime-(pause|resume)"/);
  assert.match(html, /data-testid="runtime-edit-members"[^>]*disabled/);
});
