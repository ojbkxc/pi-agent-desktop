import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

// 接线守卫：成员改模型与生命周期操作是「服务端 + 选择器都写好、UI 从没挂上」补的线，
// 一旦被后续合并悄悄摘掉就再没人叫得醒（与 restored-wiring.test.mjs 同款定点断言）。
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
await jiti.import("./AgentTeamsView.tsx");

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("成员改模型面板被挂上，且单个/批量两个入口都在", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /import \{ TeamMemberModelPanel \}/);
  assert.match(source, /<TeamMemberModelPanel\b/);
  assert.match(source, /team=\{selected\}/, "PATCH 用的必须是目录名 name");
  assert.match(source, /className="agent-teams-member-model"/, "成员行单个「换模型」");
  assert.match(source, /className="agent-teams-batch-model"/, "顶部「批量换模型」");
});

test("生命周期操作被挂上，且确认文案用 displayName + memberCount", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /import \{ TeamLifecycleActions \}/);
  assert.match(source, /<TeamLifecycleActions\b/);
  assert.match(source, /displayName=\{currentDisplayName\}/);
  assert.match(source, /memberCount=\{currentMemberCount\}/);
  // currentDisplayName 取 displayName（config.name），绝不拿 sanitize 目录名渲染
  assert.match(source, /const currentDisplayName = currentTeam\?\.displayName \?\? selected \?\? ""/);
});

test("无人值守兜底设置面被挂上（含 manualNeeds 清除入口）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /import \{ FallbackSettings \}/);
  assert.match(source, /<FallbackSettings \/>/);
});

// d5-2（v2 判真·高危）：批量→单个切换时面板原地复用，useState(memberIds) 只在挂载时
// 取值——提交会把整批成员打到 PATCH 上。守卫：面板必须按 mode+成员集重挂载，且切换
// 团队时面板关闭（跨团队残留同理）。
test("d5-2：换模型面板按 mode+成员集重挂载，切团队时关闭", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /key=\{JSON\.stringify\(\[modelPanel\.scope, modelPanel\.mode, modelPanel\.memberIds\]\)\}/);
  assert.match(source, /snapshot\.team\.incarnationId !== snapshot\.team\.id/);
  assert.match(source, /identity=\{memberModelIdentity\}/);
  assert.match(source, /setModelPanel\(null\);\s*\n\s*\}, \[selected, canControlTeam, modelIdentityKey\]\);/, "selected 变化时关闭面板");
});

// d5-3（v2 判真·高危）：生命周期组件无 key——A 团队开着回收确认框切到 B，确认会 POST
// 到 B（不可逆）。onDone 也从未接线，回收成功后名册与时间线不刷新。守卫：key 随团队
// 重挂载 + onDone 已接（携带团队名与动作）。
test("d5-3：生命周期组件按团队重挂载，onDone 已接线", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /<TeamLifecycleActions\b[\s\S]*?key=\{modelIdentityKey \?\? teamIdentity\}/);
  assert.match(source, /identity=\{selectionCurrent \? memberModelIdentity : null\}/);
  assert.match(source, /onDone=\{handleLifecycleDone\}/);
  assert.match(source, /const handleLifecycleDone = useCallback\(\(doneTeam: string, action: string, identity\?/);
  const lifecycle = await read("./TeamLifecycleActions.tsx");
  assert.match(lifecycle, /onDone\?\.\(team, action, identity \?\? undefined\)/, "onDone 必须携带操作团队名与动作");
});

// d4-1（队长转达的一行级规格）：完成度只认 countTaskStates 的 completed，
// 不得自数 status === "ended"（失败票已 ended，会被错误计成完成）。
test("d4-1：进度条 done 与统计头同源（countTaskStates.completed）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /const done = counts\.completed;/);
  assert.doesNotMatch(source, /filter\(\(ticket\) => ticket\.status === "ended"\)\.length/);
});

// #55 第一段（忙闲可见，纯读派生）：成员区标题行必须有空闲成员名单与未认领派活
// 的降级提示；派生来自 ./member-workload（纯函数，边界单测在同目录 member-workload.test.mjs）。
// 自动化边界（已拍板）：系统只检测与提示，改派/加成员由用户一键确认——本区不得出现动作按钮。
test("#55：成员区空闲名单与未认领提示已接线（纯读，无动作按钮）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /import \{ deriveMemberWorkloads, idleMemberIds \} from "\.\/member-workload"/);
  assert.match(source, /t\("teams\.workload\.idleMembers", \{ names: idleNames\.join\(", "\) \}\)/);
  assert.match(source, /t\("teams\.workload\.unassigned", \{ count: orphanCount \}\)/);
  // 空闲名单按名册顺序派生自快照（snapshot 变化即重算）。
  assert.match(source, /const idleNames = useMemo\(\(\) => \{[\s\S]*?idleMemberIds\(snapshot\)/);
  const workload = await read("./member-workload.ts");
  assert.match(workload, /export function deriveMemberWorkloads/);
  assert.match(workload, /export function idleMemberIds/);
  assert.match(workload, /export function workloadBadgeKind/);
  const band = await read("./FormationBand.tsx");
  assert.match(band, /deriveMemberWorkloads\(snapshot\)\.byMemberId/);
  assert.match(band, /data-workload=\{badge\.kind\}/);
});

// #58 一键调度动作面板挂载（v5 契约）：建议只展示、执行两段式确认、workload 失败
// 只降级面板不阻断画布；票标题由既有快照映射（缺票回退 ticketId）。
test("#58：DispatchPanel 已挂载并传快照票标题映射（建议只展示，失败不阻断画布）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /import \{ DispatchPanel \} from "@\/components\/AgentTeams\/DispatchPanel"/);
  assert.match(source, /<DispatchPanel\s/);
  assert.match(source, /team=\{selected\}/);
  assert.match(source, /snapshotStamp=\{snapshot\?\.generatedAt \?\? null\}/);
  assert.match(source, /ticketSubjects=\{ticketSubjects\}/);
  assert.match(source, /for \(const ticket of snapshot\?\.tickets \?\? \[\]\) map\[ticket\.id\] = ticket\.subject;/);
  const panel = await read("./DispatchPanel.tsx");
  // 执行端点与请求体走 v5 契约字段；add 成员已改为按 chunk 批量提交。
  assert.match(panel, /\/assignments`,\s*\{/);
  assert.match(panel, /const members = chunk\.map\(name => \(\{/);
  assert.match(panel, /body: JSON\.stringify\(\{ action: "add", members, identity: addIdentity, \.\.\.\(directStart \? \{newOnly:true\} : \{\}\) \}/);
  assert.match(source, /addIdentity=\{selectionCurrent \? memberModelIdentity : null\}/);
});

// 覆盖层/布局修复：右列固定 380 在窄视口把左栏压到 ~200px；用 min(380px, 40vw)
// 让右列随视口收缩。真实几何由 task #6 浏览器实测覆盖，此处钉住两个挂点。
test("右列桌面宽度随视口收缩，移动抽屉内检查器填满全宽", async () => {
  const view = await read("./AgentTeamsView.tsx");
  const inspector = await read("./AgentTeamsMemberInspector.tsx");
  assert.match(view, /className="agent-teams-comm-panel"/, "通信列样式挂点");
  assert.match(inspector, /width: "var\(--agent-teams-inspector-width, min\(380px, 40vw\)\)"/, "检查器桌面保留收缩宽度并接受抽屉覆盖");
  const css=await read("../../app/native-theme.css");
  assert.match(css,/\.agent-teams-view \.agent-teams-comm-panel\s*\{[^}]*width:\s*min\(380px, 40vw\)/s,"通信列桌面随视口收缩");
  assert.match(css,/\.agent-teams-right-dock--overlay\s*\{[^}]*--agent-teams-inspector-width:\s*100%;/s,"移动抽屉必须全宽");
  assert.doesNotMatch(view, /^\s*width: 380,\s*$/m, "不得再死钉 380");
  assert.doesNotMatch(inspector, /^\s*width: 380,\s*$/m, "不得再死钉 380");
});

// #63 占用行（v8 平铺契约 @ 9b7c083）：字段缺失不渲染不编造——bytes:null 不显示
// 大小（失败原因由 usageError 行如实带出）、usageError 不存在不出空文案、
// ended 严格 true 且 idleDays>=7 才提示（仅提示，无自动清理动作）。
test("#63：占用行如实展示接线（缺字段不编造、ended+闲置仅提示）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /import \{ formatTeamActivityDate, formatTeamBytes, hasDisplayableUsage, shouldNoticeIdleTeam \} from "\.\/team-usage-display"/);
  // 先收窄 currentTeam 再判可展示性（避免 possibly-undefined 绕过）。
  assert.match(source, /\{currentTeam && hasDisplayableUsage\(currentTeam\) && \(/);
  // usageError 行有错误才渲染（无错误不出空文案）。
  assert.match(source, /\{currentTeam\.usageError && \(/);
  // bytes 是 number 才显示大小行；bytes:null 不渲染大小（不显示「未知」噪音）。
  assert.match(source, /\{typeof currentTeam\.bytes === "number" && \(/);
  // ended+闲置提示走纯函数判定（严格 true + 阈值）。
  assert.match(source, /\{shouldNoticeIdleTeam\(currentTeam\) && \(/);
  // reclaim 确认文案（TeamLifecycleActions 渲染 confirmReclaim；三语值必须写明
  // 删除清单与「保留成员会话」——防退化回笼统的「删除团队数据」）。
  const lifecycle = await read("./TeamLifecycleActions.tsx");
  assert.match(lifecycle, /teams\.lifecycle\.confirmReclaim/);
  const localePlugins = await read("../../lib/i18n/locale-plugins.ts");
  assert.match(localePlugins, /删除团队记录：计划、工单、成员邮箱与回执；成员会话记录（\.jsonl）与产物保留/);
  assert.match(localePlugins, /permanently deletes the team records: plan, tickets, member mailboxes and receipts\. Member session transcripts \(\.jsonl\) and artifacts are kept/);
});

// 通信流参与者 → 成员检查器接线（对齐 cc-haha）：feed 行点参与者名字要能打开其检查器。
// feed 用 onOpenMember(WorkbenchMember) 回调；AgentTeamsView 把它接到既有的
// openMemberInspector（清任务抽屉 + 选中成员 + 展开右列）。缺这条线，名字只是死文本。
test("通信流参与者可点开成员检查器：onOpenMember 接到 openMemberInspector", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /<AgentTeamsCommunicationFeed\b/);
  assert.match(source, /onOpenMember=\{\(member, opener\) => \{[\s\S]*?openMemberInspector\(member\.id, opener \? \{ scope: teamIdentity, opener \} : undefined\)/, "参与者回调要按成员 id 和当前按钮打开检查器");
  // openMemberInspector 必须具备完整语义：清任务抽屉 + 选中成员 + 展开右列。
  assert.match(source, /const openMemberInspector = useCallback\(\(memberId: string, communicationOrigin\?: [^\n]*\) => \{[\s\S]*?setSelectedTicketId\(null\);[\s\S]*?setSelectedMemberId\(memberId\);[\s\S]*?setCommOpen\(true\);/);
});

// ── T8 独立部分：飞线生命周期 / 焦点通道 / 名册重试 / Esc 优先级 / 窄屏 ──────
const ordered = (source, ...needles) => {
  const positions = needles.map((needle) => source.indexOf(needle));
  for (let i = 0; i < positions.length; i += 1) assert.ok(positions[i] >= 0, `缺少片段：${needles[i]}`);
  for (let i = 1; i < positions.length; i += 1) assert.ok(positions[i] > positions[i - 1], `顺序错误：${needles[i]} 应在 ${needles[i - 1]} 之后`);
};

test("T8 飞线队列：headId + deadline 驱动，追加新消息不重置当前这条的计时器", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /const \[flightHead, setFlightHead\] = useState<\{ id: string; expiresAt: number \} \| null>\(null\)/);
  assert.match(source, /setFlightHead\(\{ id: next, expiresAt: Date\.now\(\) \+ MESSAGE_FLIGHT_MS \}\)/);
  // 到点下线只依赖 head：pending 追加不触发重排，否则当前这条会被无限续命。
  assert.match(source, /const remaining = Math\.max\(0, flightHead\.expiresAt - Date\.now\(\)\)/);
  assert.match(source, /\}, \[flightHead\]\);/);
  assert.doesNotMatch(source, /setFlightQueue/, "旧的数组队列计时器会随追加重置，已移除");
});

test("T8 飞线队列：进入回放/非实时清空，seen ids 按快照窗口裁剪且有上限", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /if \(timeline\.isLive\) return;\s*\n\s*setFlightHead\(null\);\s*\n\s*setFlightPending\(\[\]\);/);
  assert.match(source, /const FLIGHT_SEEN_LIMIT = \d+;/);
  assert.match(source, /if \(seen\.ids\.size > FLIGHT_SEEN_LIMIT\) \{\s*\n\s*seen\.ids = new Set\(messages\.map\(\(message\) => message\.id\)\)/);
  assert.match(source, /slice\(-FLIGHT_PENDING_LIMIT\)/);
});

test("T8 焦点通道：通信流 onFocusTask 只聚焦，不再打开任务抽屉", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /const \[focusedTicketId, setFocusedTicketId\] = useState<string \| null>\(null\)/);
  assert.match(source, /onFocusTask=\{setFocusedTicketId\}/);
  assert.doesNotMatch(source, /onFocusTask=\{\(taskId\) => setSelectedTicketId\(taskId\)\}/, "悬停不得打开任务抽屉");
  // 任务点击仍走抽屉：任务板点击不会复用旧通信按钮作为归还焦点。
  assert.match(source, /onSelectTask=\{\(ticketId, opener\) => \{[\s\S]*?setTaskMemberDrill\(null\);[\s\S]*?setTaskOpener\(\{ scope: teamIdentity, element: opener \}\);[\s\S]*?setSelectedTicketId\(ticketId\);/);
});

test("communication task drawer captures the exact connected trigger scoped to the current team", async () => {
  const source = await read("./AgentTeamsView.tsx");
  const feed = await read("./AgentTeamsCommunicationFeed.tsx");
  assert.match(feed, /onClick=\{\(event\) => onOpenTask\(focusedTaskId, event\.currentTarget\)\}/);
  assert.match(source, /onOpenTask=\{\(id, opener\) => \{[\s\S]*?setTaskOpener\(\{ scope: teamIdentity, element: opener \}\);[\s\S]*?setSelectedTicketId\(id\)/);
  assert.match(source, /returnFocusTo=\{taskOpener\?\.scope === teamIdentity \? taskOpener\?\.element : null\}/);
});

test("T8 名册：加载成功清空 listFailed，失败告警旁有重试按钮（teams.retry）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /setTeams\(data\.teams\);[\s\S]*?setListFailed\(false\);/);
  assert.match(source, /const handleRetryLists = useCallback\(\(\) => \{[\s\S]*?setListFailed\(false\);[\s\S]*?setRetryKey\(\(key\) => key \+ 1\);/);
  assert.match(source, /className="agent-teams-timeline-button agent-teams-retry"/);
  assert.match(source, /onClick=\{handleRetryLists\}/);
  assert.match(source, /t\("teams\.retry"\)/);
  // 重试键同时重拉时间线轮询（useTeamTimeline 的第二个参数）。
  assert.match(source, /useTeamTimeline\(selected, retryKey\)/);
});

test("T8 Esc：先关成员检查器 → 通信面板 → 任务抽屉；根节点仍吞掉 Esc 防停后台 agent", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /if \(event\.key === "Escape"\) event\.preventDefault\(\); handleEscapeKey\(event\);/);
  ordered(
    source,
    "const handleEscapeKey",
    "if (selectedMemberId) { setSelectedMemberId(null); return; }",
    "if (commOpen) { setCommOpen(false); return; }",
    "if (selectedTicketId) { setSelectedTicketId(null); setTaskMemberDrill(null); }",
  );
});

test("T8 焦点管理：打开面板焦点进入容器，关闭归还", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /const topPanelKey = selectedMember\s*\? `member:\$\{selectedMember\.id\}`/);
  assert.match(source, /const origin = panelFocusRef\.current\.origin;/);
  assert.match(source, /origin\.focus\(\{ preventScroll: true \}\)/);
  assert.match(source, /target\.focus\(\{ preventScroll: true \}\)/);
  // The deferred docking focus is a fallback, not an override of a control
  // that a user already focused before the browser frame was delivered.
  assert.match(source, /target\.contains\(active\)/);
  assert.match(source, /active !== activeBeforeFrame/);
  assert.match(source, /ref=\{rightDockRef\}\s*\n\s*tabIndex=\{-1\}/);
});

test("T8 窄屏：右栏以 data-layout 标出抽屉形态（几何交样式层）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /import \{ useIsMobile \} from "@\/hooks\/useIsMobile"/);
  assert.match(source, /const isMobile = useIsMobile\(\);/);
  assert.match(source, /agent-teams-right-dock--overlay/);
  assert.match(source, /data-layout=\{isMobile \? \(dockOpen \? "drawer" : "closed"\) : "side"\}/);
  assert.match(source, /className="agent-teams-comm-panel"/);
  const css=await read("../../app/native-theme.css");
  assert.match(css,/\.agent-teams-view \.agent-teams-comm-panel\s*\{[^}]*width:\s*min\(380px, 40vw\)/s);
  assert.match(css,/\.agent-teams-view \.agent-teams-comm-panel\s*\{[^}]*width:\s*100%/s,"窄屏分支整宽");
});

test("T8：编队带活动消息来自飞线 head（不再是队列下标）", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /const activeMessageId = flightHead\?\.id \?\? null;/);
  assert.match(source, /activeMessageId=\{activeMessageId\}/);
});

// ── T8 依赖接线（canvas T1/T2/T4、runtime-data T10 的实际签名）──────────────
test("T8 接线：TaskBoardCanvas 收到 focusedTicketId 与 previousSnapshot", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /<TaskBoardCanvas\b[\s\S]*?focusedTicketId=\{focusedTicketId\}/);
  assert.match(source, /previousSnapshot=\{previousSnapshot\}/);
  // previousSnapshot 与当前帧同源（时间线的前一格），不是别的缓存。
  assert.match(source, /const previousSnapshot = timeline\.selectedIndex > 0\s*\n\s*\? timeline\.snapshots\[timeline\.selectedIndex - 1\]\s*\n\s*: undefined;/);
  // 任务点击仍打开抽屉（与悬停聚焦互不混淆）。
  assert.match(source, /onSelectTask=\{\(ticketId, opener\) => \{[\s\S]*?setTaskMemberDrill\(null\);[\s\S]*?setTaskOpener\(\{ scope: teamIdentity, element: opener \}\);[\s\S]*?setSelectedTicketId\(ticketId\);/);
});

test("T8 接线：运行时控件不接受通用聊天 abort，须有精确团队身份", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /onAbortLead\?: \(\) => void;/);
  assert.match(source, /onEditMembers\?: \(\) => void;/);
  assert.doesNotMatch(source, /onAbortLead,\s*\n/);
  assert.doesNotMatch(source, /onAbort=\{onAbortLead\}/);
  assert.match(source, /<AgentTeamsRuntimeControls\b[\s\S]*?onEditMembers=\{onEditMembers\}/);
  assert.match(source, /const canChangeMemberModels = canControlTeam && selectionCurrent && memberModelIdentity !== null/);
  assert.match(source, /readOnly=\{!canControlTeam \|\| !selectionCurrent \|\| !memberModelIdentity\}/);
});

test("T8 接线：CommunicationFeed 与编队带共用同一条飞线，并收到画布聚焦票", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(
    source,
    /<AgentTeamsCommunicationFeed\b[\s\S]*?onFocusTask=\{setFocusedTicketId\}[\s\S]*?activeMessageId=\{activeMessageId\}[\s\S]*?focusedTicketId=\{focusedTicketId\}/,
  );
  // 两条通道喂的是同一个来源：飞线 head 与悬停/键盘聚焦的票。
  assert.match(source, /const activeMessageId = flightHead\?\.id \?\? null;/);
  assert.match(source, /const \[focusedTicketId, setFocusedTicketId\] = useState<string \| null>\(null\)/);
});


test("回放钉住最新帧也只读：派发、换模型、生命周期与运行时共享同一门禁", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /canControlTeam = Boolean\(selected && snapshot\?\.team\.id === selected\s*&& !timeline\.isReplaying && timeline\.isLive && !failed && !loading\)/);
  assert.match(source, /\{canControlTeam && selected && \(\s*<DispatchPanel/);
  assert.match(source, /\{canControlTeam && selected && \(\s*<section[^>]*teams\.lifecycle\.heading/);
  assert.match(source, /\{canChangeMemberModels && memberModelIdentity && modelPanel\?\.scope === modelIdentityKey && modelPanel && selected && \(\s*<TeamMemberModelPanel/);
  assert.match(source, /disabled=\{!canChangeMemberModels \|\| snapshot\.members\.length === 0\}/);
  assert.match(source, /className="agent-teams-member-model"\s*disabled=\{!canChangeMemberModels\}/);
  assert.match(source, /const canChangeMemberModels = canControlTeam && selectionCurrent && memberModelIdentity !== null/);
  assert.match(source, /readOnly=\{!canControlTeam \|\| !selectionCurrent \|\| !memberModelIdentity\}/);
});


test("Replay and stale snapshots cover the attention/member commands without changing admin placement", async () => {
  const source = await read("./AgentTeamsView.tsx");
  assert.match(source, /<AgentTeamsNeedsYou[\s\S]*?isLive=\{canControlTeam\}/);
  assert.match(source, /<AgentTeamsMemberInspector[\s\S]*?isLive=\{canControlTeam\}/);
  assert.match(source, /<AgentTeamsNeedsYou[\s\S]*?onActionDone=\{refreshAfterAction\}/);
  assert.match(source, /<AgentTeamsMemberInspector[\s\S]*?onActionDone=\{refreshAfterAction\}/);
  assert.match(source, /if \(teamIdentity && refreshScope\.current === teamIdentity\)/);
});


test("task owner drill retains the same scoped task, and portal owns its return focus", async () => {
 const source = await read("./AgentTeamsView.tsx");
 assert.match(source, /const inspectTaskOwner = [\s\S]*?snapshot\.team\.id !== selected[\s\S]*?setTaskMemberDrill\(\{ scope: teamIdentity, ticketId: selectedTicketId, memberId \}\);[\s\S]*?setSelectedMemberId\(memberId\);/);
 assert.match(source, /onSelectMember=\{inspectTaskOwner\}/);
 assert.match(source, /suspended=\{taskDetailSuspended\}/);
 assert.match(source, /backToTask=\{taskDetailSuspended\}/);
 assert.match(source, /if \(topPanelKey === "ticket"\) return;/);
 const detail = await read("./AgentTeamTaskDetail.tsx");
 assert.match(detail, /hidden=\{suspended\}[\s\S]*?inert=\{suspended\}/);
 assert.match(detail, /prior\.element\.dataset\.taskOwnerId === prior\.memberId/);
 assert.match(source, /allowReturnFocus=\{\(\) => currentTeamIdentityRef\.current === teamIdentity\}/);
 assert.match(detail, /suspendedRef\.current \|\| allowReturnFocusRef\.current\?\.\(\) === false/);
});
