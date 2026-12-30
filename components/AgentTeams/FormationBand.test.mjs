import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const {
  FormationBand,
  formationRequiredWidth,
  runningAssignmentCount,
  runningTicketsByMember,
} = await jiti.import("./FormationBand.tsx");
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const render = (snapshot, width = 1280, extra = {}) => renderToStaticMarkup(React.createElement(
  I18nProvider,
  { initialLocale: "en" },
  React.createElement(FormationBand, { snapshot, width, ...extra }),
));

function member(id, overrides = {}) {
  return {
    id,
    name: id,
    role: "member",
    model: null,
    providerName: null,
    color: "blue",
    status: "idle",
    activity: "idle",
    sessionId: `${id}-session`,
    cwd: "",
    worktreePath: null,
    lastError: null,
    joinedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function assignment(outcome) {
  return { id: `a-${outcome}`, status: "ended", outcome, assignee: "w1", memberId: "w1", sessionId: null, startedAt: null, result: null };
}

function ticket(id, overrides = {}) {
  return {
    id,
    subject: `任务 ${id}`,
    description: "",
    ownerId: "w1",
    status: "open",
    dependencies: [],
    assignments: [],
    source: "plan",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function snapshot(members, tickets = []) {
  return {
    version: 1,
    generatedAt: "2026-01-01T00:00:00.000Z",
    team: { id: "t", name: "demo", description: "", createdAt: "2026-01-01T00:00:00.000Z", leadSessionId: "lead-session", status: "running", incarnationId: "i" },
    members,
    tickets,
    lanes: [],
    flows: [],
    taskAnchors: [],
    tasks: [],
    receipts: [],
  };
}

const LEAD = member("lead", { name: "team-lead", role: "orchestrator", color: "gray", status: "running", sessionId: "lead-session", model: "claude-sonnet" });

test("renders the formation band with a centered lead card and the member row", () => {
  const html = render(snapshot([LEAD, member("w1", { status: "running", model: "gpt-5" }), member("w2")]));
  assert.match(html, /data-testid="agent-teams-formation"/);
  assert.match(html, /agent-teams-formation-card--lead/);
  assert.match(html, /data-member-id="lead"/);
  assert.match(html, /data-member-id="w1"/);
  assert.match(html, /data-member-id="w2"/);
  // 两条总线都画出来
  assert.match(html, /data-channel="lead"/);
  assert.match(html, /data-channel="peer"/);
});

test("member cards expose work state, model chip and the segmented progress bar", () => {
  const html = render(snapshot(
    [LEAD, member("w1", { status: "running", model: "gpt-5" })],
    [
      ticket("t1", { status: "ended", assignments: [assignment("completed")] }),
      ticket("t2", { status: "ended", assignments: [assignment("failed")] }),
    ],
  ));
  assert.match(html, /data-member-state="working"/);
  assert.match(html, /agent-teams-formation-state--working/);
  assert.match(html, /data-segment="completed"/);
  assert.match(html, /data-segment="failed"/);
  assert.match(html, /agent-teams-formation-badge--failed/, "最紧急段决定徽标");
  assert.match(html, /gpt-5/);
});

test("省去进度条与徽标：名下无票的成员只显示工作态", () => {
  const html = render(snapshot([LEAD, member("w1")]));
  assert.match(html, /data-member-id="w1"/);
  assert.doesNotMatch(html, /data-segment=/);
  assert.doesNotMatch(html, /agent-teams-formation-badge/);
});

// #55（忙闲可见，规格变更说明：无票成员原来「只显示工作态」，忙闲需求要求最闲的
// 人也可见——无票成员正是最空闲的，故其 meta-row 渲染「无积压」pill；分段条与
// urgency 徽标仍不渲染。口径变更依据：团队吞吐需求 #55 第一段。）
// 注意：本文件已有的 assignment(outcome) fixture status 恒为 "ended"（outcome 才是
// 参数）；忙闲派生只认 status ∈ {running, pending}，这里用 status 正确的本地 helper。
const liveAssignment = (status) => ({
  id: `live-${status}`, status, memberId: "w1", assignee: "w1",
  sessionId: null, startedAt: null, lastActivityAt: null, result: null, outcome: null,
});
test("忙闲 pill：无票成员渲染 idle「无积压」，running/pending 计数入 pill，lead 不显示", () => {
  // 无票成员 → idle pill；无分段条与 urgency 徽标的口径保持。
  const idleHtml = render(snapshot([LEAD, member("w1")]));
  assert.match(idleHtml, /data-workload="idle"/);
  assert.match(idleHtml, /agent-teams-formation-workload--idle/);
  assert.doesNotMatch(idleHtml, /data-segment=/);
  assert.doesNotMatch(idleHtml, /agent-teams-formation-badge/);

  // running 优先于 pending：1 running + 2 pending → running pill。
  const busyHtml = render(snapshot(
    [LEAD, member("w1", { status: "running" })],
    [
      ticket("t1", { assignments: [liveAssignment("running")] }),
      ticket("t2", { assignments: [liveAssignment("pending")] }),
      ticket("t3", { assignments: [liveAssignment("pending")] }),
    ],
  ));
  assert.match(busyHtml, /data-workload="running"/);
  assert.doesNotMatch(busyHtml, /data-workload="pending"/);

  // 只有 pending → pending pill。
  const queuedHtml = render(snapshot(
    [LEAD, member("w1")],
    [ticket("t1", { assignments: [liveAssignment("pending")] })],
  ));
  assert.match(queuedHtml, /data-workload="pending"/);

  // lead 卡不显示忙闲 pill（lead 不接票，恒空闲的标是噪音）。
  const leadOnly = render(snapshot([LEAD]));
  assert.doesNotMatch(leadOnly, /data-workload=/);
});

test("member card names remain concise while progress and workload descriptions follow all three locales",()=>{
  const data=snapshot([LEAD,member("w1",{status:"running"}),member("w2")],[
    ticket("done",{status:"ended",assignments:[assignment("completed")]}),
    ticket("running",{assignments:[liveAssignment("running")]}),
  ]);
  for(const [locale,progress,running,idle] of [
    ["en","1/2 tasks done","1 running","Idle · no backlog"],
    ["zh-CN","1/2 个任务已完成","1 项进行中","空闲 · 无积压"],
    ["zh-TW","1/2 個任務已完成","1 項進行中","空閒 · 無積壓"],
  ]){
    const html=renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:locale},
      React.createElement(FormationBand,{snapshot:data,width:1280})));
    const card=id=>html.match(new RegExp(`<article[^>]*data-member-id="${id}"[^>]*>[\\s\\S]*?</article>`))?.[0];
    const desc=id=>{
      const markup=card(id),ref=markup?.match(/aria-describedby="([^"]+)"/)?.[1];
      assert.ok(ref,id);return markup.slice(markup.indexOf(`<span id="${ref}" hidden=""`));
    };
    assert.ok(desc("w1").includes(progress),locale);
    assert.ok(desc("w1").includes(running),locale);
    assert.ok(desc("w2").includes(idle),locale);
    assert.doesNotMatch(card("lead"),/aria-describedby=/,"lead without displayed workload has no fabricated description");
  }
});

test("成员超过 1 个时给出「按紧急度重排」按钮，单个成员时不出现", () => {
  const many = render(snapshot([LEAD, member("w1"), member("w2")]));
  assert.match(many, /agent-teams-formation-sort/);
  const one = render(snapshot([LEAD, member("w1")]));
  assert.doesNotMatch(one, /agent-teams-formation-sort/);
});

test("无成员时渲染空带不崩溃", () => {
  const html = render(snapshot([]));
  assert.match(html, /data-testid="agent-teams-formation"/);
  assert.doesNotMatch(html, /data-member-id=/);
});

test("parked 成员显示为独立态（不并入 idle/stopped）", () => {
  const html = render(snapshot([LEAD, member("w1", { status: "parked" })]));
  assert.match(html, /data-member-state="parked"/);
  assert.match(html, /agent-teams-formation-state--parked/);
});

// 需求2（信息展示全）：分段色条只有颜色，视觉用户读不出比例；completed/total
// 必须以文字直接可见（数据本就存在于 FormationMember）。
test("进度条旁直接可见完成计数 n/m", () => {
  const html = render(snapshot(
    [LEAD, member("w1", { status: "running" })],
    [
      ticket("t1", { status: "ended", assignments: [assignment("completed")] }),
      ticket("t2", { status: "ended", assignments: [assignment("failed")] }),
    ],
  ));
  assert.match(html, /agent-teams-formation-progress-row/);
  assert.match(html, /agent-teams-formation-progress-count/);
  assert.match(html, />1\/2</, "1 张 completed / 共 2 张票");
  // 读屏语义仍由进度条的 aria-label 承担，可见计数不重复朗读。
  assert.match(html, /aria-hidden="true">1\/2</);
});

test("activeMessageId：消息沿编队总线飞过，带本地化标签", () => {
  const snap = snapshot([LEAD, member("w1", { status: "running" })]);
  snap.messages = [{
    id: "m1",
    from: "team-lead",
    to: "w1",
    recipients: ["w1"],
    kind: "direct",
    text: "go",
    timestamp: "2026-01-01T00:00:00.000Z",
  }];
  const html = render(snap, 1280, { activeMessageId: "m1" });
  assert.match(html, /data-testid="agent-teams-formation-flight"/);
  assert.match(html, /data-flight-channel="lead"/);
  assert.match(html, /data-flight-tone="assignment"/);
  assert.match(html, /agent-teams-formation-flight-chip/);
  assert.match(html, />Assignment</, "标签来自 teams.communication.assignment");
});

test("没有活动消息时不画飞线", () => {
  const html = render(snapshot([LEAD, member("w1")]));
  assert.doesNotMatch(html, /agent-teams-formation-flight/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 本轮修复：并发可视化（成员同时跑多张票不得被折叠成一张）+ 多人布局宽度。
// ─────────────────────────────────────────────────────────────────────────────

/** 一条 running 派活（并发口径只认 status=running + memberId）。 */
const running = (id, memberId = "w1") => ({
  id,
  status: "running",
  memberId,
  assignee: memberId,
  sessionId: null,
  startedAt: null,
  lastActivityAt: null,
  result: null,
  outcome: null,
});

/** 取某张成员卡的属性片段（到下一个 > 为止）。 */
function memberTag(html, id) {
  const start = html.indexOf(`data-member-id="${id}"`);
  assert.ok(start >= 0, `找到成员卡 ${id}`);
  const open = html.lastIndexOf("<", start);
  const close = html.indexOf(">", start);
  return html.slice(open, close + 1);
}

test("formationRequiredWidth：成员排实际需要的画布宽度（单人/单成员不提要求）", () => {
  assert.equal(formationRequiredWidth(0), 0);
  assert.equal(formationRequiredWidth(1), 0, "只有 lead：任意宽度都放得下");
  assert.equal(formationRequiredWidth(2), 0, "1 个成员：居中即可");
  // 3 人 = lead + 2 个成员：两个成员中心相距一个 PITCH，再加一张卡宽与左右留白。
  assert.equal(formationRequiredWidth(3), 200 + 176 + 32);
  // 分行后宽度要求**饱和**：单行最多 MAX_MEMBERS_PER_ROW 张卡，多出来的人往下排，
  // 画布不再按「59 个成员一整行」要 11.8k px（旧行为）。
  assert.equal(formationRequiredWidth(9), 7 * 200 + 176 + 32, "8 个成员 = 单行上限");
  assert.equal(formationRequiredWidth(60), formationRequiredWidth(9), "超过单行上限不再要更多宽度");
  assert.ok(formationRequiredWidth(60) < 2000, "60 个成员不再要求 11.8k px 画布");
});

test("成员多时编队带分行：行数、行 y 与画布宽度都不再失控", async () => {
  const { MAX_MEMBERS_PER_ROW, MEMBER_ROW_PITCH, MEMBER_TOP, formationBandBottom } =
    await jiti.import("@/lib/agent-teams-formation-layout.ts");
  const members = [LEAD, ...Array.from({ length: 19 }, (_, index) => member(`w${index}`))];
  const html = render(snapshot(members), 1280);
  // 20 人 = lead + 19 个成员；1280 宽一行 6 张 → 4 行。
  assert.match(html, /data-rows="4"/);
  // 每行一支 peer 总线；第 2 行起还有行间连线。
  const peerRows = html.match(/data-channel="peer" data-row="\d+"/g) ?? [];
  assert.equal(peerRows.length, 4, "每行一支 peer 总线");
  const rowLinks = html.match(/data-channel="row-link" data-row="\d+"/g) ?? [];
  assert.equal(rowLinks.length, 3, "4 行需要 3 条行间连线");
  // 第 2 行卡片顶边下移一个 MEMBER_ROW_PITCH（不再全部压在 MEMBER_TOP）。
  assert.ok(html.includes(`top:${MEMBER_TOP}px`), "首行仍在 MEMBER_TOP");
  assert.ok(html.includes(`top:${MEMBER_TOP + MEMBER_ROW_PITCH}px`), "第二行下移一行距");
  // 带高随行数增长：任务泳道要跟着下移（见 TaskBoardCanvas 的 formationOffset）。
  const expectedBottom = formationBandBottom(4);
  assert.ok(html.includes(`height:${expectedBottom}px`), "编队带容器高度按行数撑开");
  assert.ok(expectedBottom > 410, "多行时带底边超过单行的 410");
  assert.ok(MAX_MEMBERS_PER_ROW === 8);
});

test("runningTicketsByMember / runningAssignmentCount：成员同时跑多张票（并发不被折叠）", () => {
  const snap = snapshot(
    [LEAD, member("w1", { status: "running" })],
    [
      ticket("t1", { assignments: [running("a1")] }),
      // 同一张票两条 running 派活：票只算一次（票是并发的单位）。
      ticket("t2", { assignments: [running("a2"), running("a3")] }),
      // pending 不算在跑。
      ticket("t3", { assignments: [{ ...running("a4"), status: "pending" }] }),
      // 未落在名册上的派活：仍按 memberId 归组（memberId 为 null 才丢弃），
      // 只是不会有卡片渲染它；全队并发数照算。
      ticket("t4", { assignments: [running("a5", "ghost")] }),
    ],
  );
  const byMember = runningTicketsByMember(snap);
  assert.deepEqual(byMember.get("w1"), ["t1", "t2"]);
  assert.deepEqual(byMember.get("ghost"), ["t4"], "只按 memberId 归组，是否有名册成员由卡片层决定");
  assert.equal(runningAssignmentCount(snap.tickets), 4, "三条 running 在名册成员 + 一条 orphan");

  const html = render(snap);
  assert.equal(memberTag(html, "w1").includes('data-concurrent-tickets="2"'), true, "卡上如实给出 2 张在跑");
  assert.match(html, /×2/, "并发数直接写在任务行上，而不是只画第一张");
  assert.equal(memberTag(html, "lead").includes('data-concurrent-tickets="0"'), true);
  // 全队并发读数：标题旁的「N 项进行中」。
  assert.match(html, /data-testid="agent-teams-formation-running"/);
  assert.match(html, /4 running/);
  assert.equal(memberTag(html, "w1").includes('data-current-ticket="t1"'), true, "当前票仍是最近活动的那张");
});

test("单张在跑时不加 ×N（保持既有单任务口径）", () => {
  const html = render(snapshot(
    [LEAD, member("w1", { status: "running" })],
    [ticket("t1", { assignments: [running("a1")] })],
  ));
  const tag = memberTag(html, "w1");
  assert.equal(tag.includes('data-concurrent-tickets="1"'), true);
  assert.doesNotMatch(html, /×1/);
  assert.match(html, /Working on #t1/);
});

test("长成员名不撑破卡片：名字节点带 title 与折行护栏", () => {
  const longName = "worker-" + "x".repeat(80);
  const html = render(snapshot([LEAD, member(longName)]));
  const nameIndex = html.indexOf(longName);
  assert.ok(nameIndex > 0, "全名仍在 DOM 里（title）");
  assert.match(html, /overflow-wrap:anywhere/, "flex 子项给折行护栏");
  assert.match(html, /min-width:0/, "flex 子项必须能收缩，ellipsis 才生效");
});

test("分行后飞线跟着成员所在行走（第 2 行不被画回首行总线）", async () => {
  const { LEAD_BUS_Y, MEMBER_ROW_PITCH } = await jiti.import("@/lib/agent-teams-formation-layout.ts");
  // 9 个成员：6 张首行 + 3 张第二行 → w6 落在第二行。
  const members = [LEAD, ...Array.from({ length: 9 }, (_, index) => member(`w${index}`))];
  const snap = snapshot(members);
  snap.messages = [{
    id: "m-row",
    from: "team-lead",
    to: "w6",
    recipients: ["w6"],
    kind: "direct",
    text: "go",
    timestamp: "2026-01-01T00:00:00.000Z",
  }];
  const html = render(snap, 1280, { activeMessageId: "m-row" });
  const flights = html.match(/data-testid="agent-teams-formation-flight"[^>]*d="([^"]+)"/g) ?? [];
  assert.equal(flights.length, 1, "一条消息一条飞线");
  const rowBusY = LEAD_BUS_Y + MEMBER_ROW_PITCH;
  assert.ok(flights[0].includes(`,${rowBusY}`), `飞线走第二行总线 y=${rowBusY}：${flights[0]}`);
  assert.ok(!flights[0].includes(`,${LEAD_BUS_Y} `), "不再回落到首行总线");
});
