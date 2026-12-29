import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { applyTeamMemberModelChanges, sanitizeTeamName, readTeamWorkbench } = await jiti.import(
  "@/lib/agent-teams-swimlane-store.ts",
);

// ── fixture ────────────────────────────────────────────────────────────────────

const BASE_CONFIG = {
  name: "demo",
  createdAt: 1,
  members: [
    { agentId: "m-a", name: "a", joinedAt: 1, cwd: "D:/proj" },
    { agentId: "m-b", name: "b", joinedAt: 1, cwd: "D:/proj" },
  ],
};

const BASE_LIFECYCLE = {
  version: 1,
  members: {
    a: { name: "a", status: "running", sessionId: "s-a", updatedAt: 1 },
  },
};

const PLAN_ONLY = {
  createdAt: 111,
  members: [{ id: "p-c", name: "c", agentType: "general-purpose", runtime: { modelId: "plan-old" } }],
  tasks: [],
};

/** 建一个临时团队根目录并切到它（PI_TEAM_DIR）；返回 { dir, configPath }。 */
async function setupTeam(t, { config = BASE_CONFIG, lifecycle = null, plan = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-team-store-"));
  const previousDir = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previousDir === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previousDir;
    await rm(root, { recursive: true, force: true });
  });

  const dir = join(root, sanitizeTeamName("demo"));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  if (lifecycle) await writeFile(join(dir, "lifecycle.json"), JSON.stringify(lifecycle));
  if (plan) await writeFile(join(dir, "plan.json"), JSON.stringify(plan));
  return { dir, configPath: join(dir, "config.json") };
}

const memberOf = (config, id) => config.members.find((member) => member.agentId === id);

// ── tests ──────────────────────────────────────────────────────────────────────

test("并发两次改不同成员：两个改动都落盘（队列内写前重读合并，后写不覆盖先写）", async (t) => {
  const { configPath } = await setupTeam(t);
  const deliver = async () => ({ kind: "applied" });

  await Promise.all([
    applyTeamMemberModelChanges({
      teamName: "demo",
      updates: [{ memberId: "m-a", provider: "p1", modelId: "model-a" }],
      deliver,
    }),
    applyTeamMemberModelChanges({
      teamName: "demo",
      updates: [{ memberId: "m-b", provider: "p2", modelId: "model-b" }],
      deliver,
    }),
  ]);

  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(memberOf(config, "m-a").model, "model-a", "先完成者的改动没有被后写者的旧快照覆盖");
  assert.equal(memberOf(config, "m-a").providerId, "p1");
  assert.equal(memberOf(config, "m-b").model, "model-b", "后完成者的改动也落盘");
  assert.equal(memberOf(config, "m-b").providerId, "p2");
});

test("高并发同写一个团队：config.json 始终可解析、不留下临时文件", async (t) => {
  const { dir, configPath } = await setupTeam(t);
  const deliver = async () => ({ kind: "applied" });

  await Promise.all(Array.from({ length: 8 }, (_, index) =>
    applyTeamMemberModelChanges({
      teamName: "demo",
      updates: [{ memberId: "m-a", provider: `p${index}`, modelId: `model-${index}` }],
      deliver,
    })));

  const files = await readdir(dir);
  assert.deepEqual(
    files.filter((name) => name.endsWith(".tmp")),
    [],
    "每次写回的随机临时文件都被 rename 或清掉",
  );
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const final = memberOf(config, "m-a");
  assert.match(final.model, /^model-\d$/, "串行落盘后最终值是某一次完整写入，不是撕裂内容");
  assert.match(final.providerId, /^p\d$/);
});

test("投递抛错的成员不进落盘意图，同批其他成员照写", async (t) => {
  const { configPath } = await setupTeam(t, { lifecycle: BASE_LIFECYCLE });
  const deliver = async (sessionId) => {
    if (sessionId === "s-a") throw new Error("Model not found");
    return { kind: "applied" };
  };

  const outcome = await applyTeamMemberModelChanges({
    teamName: "demo",
    updates: [
      { memberId: "m-a", provider: "p", modelId: "nope" },
      { memberId: "m-b", provider: "p", modelId: "model-b" },
    ],
    deliver,
  });

  assert.deepEqual(outcome.results.map((result) => result.status), ["failed", "saved"]);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(memberOf(config, "m-a").model, undefined, "失败的成员不改盘");
  assert.equal(memberOf(config, "m-b").model, "model-b", "无会话成员照写（saved）");
});

test("plan 独有成员在队列合并阶段追加名册（幂等、不写 sessionId）", async (t) => {
  const { configPath } = await setupTeam(t, { plan: PLAN_ONLY });
  // p-c 没有会话条目：deliver 不应被调用，被调用即抛错并暴露为 failed。
  const deliver = async () => {
    throw new Error("不应投递");
  };

  await applyTeamMemberModelChanges({
    teamName: "demo",
    updates: [{ memberId: "p-c", provider: "ty", modelId: "m1" }],
    deliver,
  });
  await applyTeamMemberModelChanges({
    teamName: "demo",
    updates: [{ memberId: "p-c", provider: "ty", modelId: "m2" }],
    deliver,
  });

  const config = JSON.parse(await readFile(configPath, "utf8"));
  const carols = config.members.filter((member) => member.agentId === "p-c");
  assert.equal(carols.length, 1, "不重复追加");
  assert.equal(carols[0].model, "m2");
  assert.equal(carols[0].providerId, "ty");
  assert.equal(carols[0].sessionId, undefined, "追加条目刻意不写 sessionId");
  assert.equal(carols[0].agentType, "general-purpose", "角色保持 plan 口径");
});

test("消息按时间解析排序：不同时区偏移的 ISO 时间戳不会被字符串比较排反", async (t) => {
  const { dir } = await setupTeam(t);
  await mkdir(join(dir, "inboxes"), { recursive: true });
  await writeFile(
    join(dir, "inboxes", "a.json"),
    JSON.stringify([
      // 01:00Z（本地 +08:00 的 09:00）在前，02:00Z 在后。
      { id: "m1", from: "b", text: "early", timestamp: "2026-11-21T09:00:00+08:00" },
      { id: "m2", from: "b", text: "late", timestamp: "2026-11-21T02:00:00Z" },
    ]),
  );

  const snapshot = await readTeamWorkbench("demo");
  assert.ok(snapshot, "团队应可读");
  // 字符串比较会把 `…02:00:00Z` 排在 `…09:00:00+08:00` 之前（错误）；按毫秒解析才是真实先后。
  assert.deepEqual(snapshot.messages.map((message) => message.text), ["early", "late"]);
});

// ── 团队并发上限（teamQuota / env）与名额预留（本轮新增）─────────────────────

const quotaApi = await jiti.import("@/lib/agent-teams-swimlane-store.ts");
const {
  TEAM_QUOTA_DEFAULTS,
  TEAM_QUOTA_RANGES,
  readTeamQuotaLimits,
  readTeamQuotaResolution,
  readTeamQuotaSettings,
  writeTeamQuotaSettings,
  readTeamSpawnConcurrency,
  tryReserveTeamWorkerSlot,
  releaseQuotaSlot,
  quotaInflightCount,
  readGlobalRosterWorkers,
} = quotaApi;

/** 临时 settings.json 路径（不存在 = 从没写过设置项）。 */
async function tempSettings(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-team-quota-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "pi-web", "settings.json");
}

const CLEAN_ENV = {};

test("默认上限更宽：每团队 16 / 全局 64（无 env、无设置项）", async (t) => {
  const settingsPath = await tempSettings(t);
  const limits = readTeamQuotaLimits(CLEAN_ENV, settingsPath);
  assert.deepEqual(limits, { perTeamLimit: 16, globalLimit: 64 });
  assert.equal(TEAM_QUOTA_DEFAULTS.perTeamLimit, 16);
  assert.equal(TEAM_QUOTA_DEFAULTS.globalLimit, 64);
  const resolution = readTeamQuotaResolution(CLEAN_ENV, settingsPath);
  assert.deepEqual(resolution.sources, { perTeamLimit: "default", globalLimit: "default" });
});

test("env 覆盖 + 全局同义 env 名（PI_TEAM_MAX_GLOBAL_WORKERS / PI_TEAM_MAX_WORKERS）都认", async (t) => {
  const settingsPath = await tempSettings(t);
  assert.deepEqual(
    readTeamQuotaLimits({ PI_TEAM_MAX_MEMBERS: "24", PI_TEAM_MAX_GLOBAL_WORKERS: "48" }, settingsPath),
    { perTeamLimit: 24, globalLimit: 48 },
  );
  assert.deepEqual(
    readTeamQuotaLimits({ PI_TEAM_MAX_WORKERS: "40" }, settingsPath),
    { perTeamLimit: 16, globalLimit: 40 },
    "文档/旧版出现过的同义名要继续生效（读的人不该踩空）",
  );
  const resolution = readTeamQuotaResolution({ PI_TEAM_MAX_WORKERS: "40" }, settingsPath);
  assert.deepEqual(resolution.sources, { perTeamLimit: "default", globalLimit: "env" });
});

test("env 里的 0 与负数都表示「不限」，其余非法值回落下一层", async (t) => {
  const settingsPath = await tempSettings(t);
  writeTeamQuotaSettings({ perTeamLimit: 20, globalLimit: 100 }, settingsPath);
  // 0（以及负数）是操作者明确要的「别拦我」，不是「非法值」——它必须生效为 0，而不是
  // 悄悄回落到设置项，否则「设了 0 却还撞上限」会变成一个查不出来的黑箱。
  for (const unlimited of ["0", "-3"]) {
    assert.deepEqual(
      readTeamQuotaLimits({ PI_TEAM_MAX_MEMBERS: unlimited, PI_TEAM_MAX_GLOBAL_WORKERS: unlimited }, settingsPath),
      { perTeamLimit: 0, globalLimit: 0 },
      `env=${JSON.stringify(unlimited)} 应表示不限`,
    );
  }
  for (const bad of ["abc", "", "  "]) {
    assert.deepEqual(
      readTeamQuotaLimits({ PI_TEAM_MAX_MEMBERS: bad, PI_TEAM_MAX_GLOBAL_WORKERS: bad }, settingsPath),
      { perTeamLimit: 20, globalLimit: 100 },
      `env=${JSON.stringify(bad)} 应回落设置项`,
    );
  }
});

test("设置项 teamQuota 生效且来源可辨；env 优先于设置项（如实例来源，避免「改了不生效」黑箱）", async (t) => {
  const settingsPath = await tempSettings(t);
  const saved = writeTeamQuotaSettings({ perTeamLimit: 24, globalLimit: 96 }, settingsPath);
  assert.deepEqual(saved, { perTeamLimit: 24, globalLimit: 96 });
  assert.deepEqual(readTeamQuotaSettings(settingsPath), { perTeamLimit: 24, globalLimit: 96 });

  const fromSettings = readTeamQuotaResolution(CLEAN_ENV, settingsPath);
  assert.deepEqual(
    { perTeamLimit: fromSettings.perTeamLimit, globalLimit: fromSettings.globalLimit },
    { perTeamLimit: 24, globalLimit: 96 },
  );
  assert.deepEqual(fromSettings.sources, { perTeamLimit: "settings", globalLimit: "settings" });

  // env 顶掉设置项：值是 env 的，来源如实标 env（设置页据此提示「被环境变量覆盖」）。
  const overridden = readTeamQuotaResolution({ PI_TEAM_MAX_MEMBERS: "8" }, settingsPath);
  assert.equal(overridden.perTeamLimit, 8);
  assert.equal(overridden.sources.perTeamLimit, "env");
  assert.equal(overridden.globalLimit, 96);
  assert.equal(overridden.sources.globalLimit, "settings");
});

test("writeTeamQuotaSettings：只改一个字段时另一个保留；越界/非整数抛 RangeError（不静默夹取）", async (t) => {
  const settingsPath = await tempSettings(t);
  writeTeamQuotaSettings({ perTeamLimit: 18, globalLimit: 72 }, settingsPath);
  writeTeamQuotaSettings({ globalLimit: 128 }, settingsPath);
  assert.deepEqual(readTeamQuotaSettings(settingsPath), { perTeamLimit: 18, globalLimit: 128 });

  assert.throws(() => writeTeamQuotaSettings({ perTeamLimit: 0 }, settingsPath), RangeError);
  assert.throws(() => writeTeamQuotaSettings({ globalLimit: TEAM_QUOTA_RANGES.globalLimit.max + 1 }, settingsPath), RangeError);
  assert.throws(() => writeTeamQuotaSettings({ perTeamLimit: 8.5 }, settingsPath), RangeError);
  assert.deepEqual(readTeamQuotaSettings(settingsPath), { perTeamLimit: 18, globalLimit: 128 }, "被拒的写入不落盘");
});

test("readTeamSpawnConcurrency：默认 4，env 可调并夹到 1..16", () => {
  assert.equal(readTeamSpawnConcurrency(CLEAN_ENV), 4);
  assert.equal(readTeamSpawnConcurrency({ PI_TEAM_MAX_SPAWN_CONCURRENCY: "8" }), 8);
  assert.equal(readTeamSpawnConcurrency({ PI_TEAM_MAX_SPAWN_CONCURRENCY: "0" }), 4, "非正回落默认");
  assert.equal(readTeamSpawnConcurrency({ PI_TEAM_MAX_SPAWN_CONCURRENCY: "99" }), 16);
});

test("名额预留：真实 .quota.lock 下并发 6 个请求限 2 ⇒ 恰 2 成，释放后可再用", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-team-quota-reserve-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });

  const decisions = await Promise.all(Array.from({ length: 6 }, () =>
    tryReserveTeamWorkerSlot({ globalLimit: 2, readTotal: async () => 0 })));
  const granted = decisions.filter((decision) => decision.granted);
  const refused = decisions.filter((decision) => !decision.granted);
  assert.equal(granted.length, 2, "在途预留必须挡住其它并发请求（不超卖）");
  assert.equal(refused.length, 4);
  assert.equal(quotaInflightCount(), 2);
  for (const decision of refused) assert.equal(decision.limit, 2, "拒单要能带出上限数字");

  for (const decision of granted) releaseQuotaSlot(decision.reservationId);
  assert.equal(quotaInflightCount(), 0);
  const after = await Promise.all(Array.from({ length: 2 }, () =>
    tryReserveTeamWorkerSlot({ globalLimit: 2, readTotal: async () => 0 })));
  assert.equal(after.filter((decision) => decision.granted).length, 2, "释放后名额立刻可用");
  for (const decision of after) if (decision.reservationId) releaseQuotaSlot(decision.reservationId);
  assert.equal(quotaInflightCount(), 0);
});

test("quota admission cannot lose a reservation that becomes a roster row during a read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-team-quota-handoff-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const readTotal = async () => (await readGlobalRosterWorkers()).total;
  const held = await tryReserveTeamWorkerSlot({ globalLimit: 1, readTotal });
  assert.equal(held.granted, true);
  t.after(() => releaseQuotaSlot(held.reservationId));
  let published = false;
  const decision = await tryReserveTeamWorkerSlot({
    globalLimit: 1, readTotal: async () => {
      const captured = await readTotal();
      if (!published) {
        published = true;
        // A has been admitted. B has sampled A's old on-disk count; before
        // its asynchronous read returns, A publishes its roster and releases.
        assert.equal(captured, 0);
        await mkdir(join(root, "one"));
        await writeFile(join(root, "one", "config.json"), JSON.stringify({
          name: "one", members: [{ name: "team-lead" }, { name: "worker" }],
        }));
        releaseQuotaSlot(held.reservationId);
      }
      return captured;
    },
  });
  if (decision.reservationId) t.after(() => releaseQuotaSlot(decision.reservationId));
  assert.equal(await readTotal(), 1);
  assert.equal(decision.granted, false, "old roster + new inflight count must never grant a second slot");
});

test("a rolled-back reservation ending during a scan does not permanently consume capacity", async (t) => {
  const withLock = async (run) => run();
  const held = await tryReserveTeamWorkerSlot({ globalLimit: 1, readTotal: async () => 0, withLock });
  assert.ok(held.granted);
  t.after(() => releaseQuotaSlot(held.reservationId));
  let reads = 0;
  const next = await tryReserveTeamWorkerSlot({
    globalLimit: 1, withLock, readTotal: async () => {
      reads++;
      releaseQuotaSlot(held.reservationId); // refused by the host; no roster row
      return 0;
    },
  });
  if (next.reservationId) t.after(() => releaseQuotaSlot(next.reservationId));
  assert.equal(next.granted, true);
  assert.equal(next.inflight, 1);
  assert.equal(reads, 2);
});

test("readGlobalRosterWorkers：多团队 × 几十名成员全部计数（并行读盘不吞成员）", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-team-quota-many-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });

  let expected = 0;
  for (const team of ["team-a", "team-b", "team-c"]) {
    const members = [{ agentId: `${team}-lead`, name: "team-lead", joinedAt: 1, cwd: "D:/p" }];
    for (let index = 0; index < 20; index += 1) {
      members.push({ agentId: `${team}-w${index}`, name: `w${index}`, joinedAt: 1, cwd: "D:/p" });
    }
    expected += 20;
    await mkdir(join(root, team), { recursive: true });
    await writeFile(join(root, team, "config.json"), JSON.stringify({ name: team, createdAt: 1, members }));
    // plan 独有成员也要计（launch 派发只写 plan）。
    await writeFile(join(root, team, "plan.json"), JSON.stringify({
      members: [{ id: `${team}-p1`, name: "plan-only" }],
    }));
    expected += 1;
  }
  const { total } = await readGlobalRosterWorkers();
  assert.equal(total, expected, `3 团队 × (20 worker + 1 plan 独有) 全部计入，实际 ${total}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 本轮修复：config 名册单边缺失条目不得整条丢掉（与 readMergedRoster 对齐）。
// ─────────────────────────────────────────────────────────────────────────────

test("readTeamConfigSnapshot：缺 name / agentId 的条目用另一边兜底（不再从名册隐身）", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-team-snapshot-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, "team-x");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({
    name: "team-x",
    createdAt: 1,
    leadSessionId: "sess-lead",
    members: [
      { agentId: "m-lead", name: "team-lead", sessionId: "sess-lead", joinedAt: 1, cwd: "D:/p" },
      // 老版本 / 手工改过的 config：只有 agentId。
      { agentId: "m-only-id", joinedAt: 1, cwd: "D:/p" },
      // 只有 name（例如 plan 合并后回写的条目）。
      { name: "only-name", joinedAt: 1, cwd: "D:/p" },
      // 两边都空：仍然丢弃（没有任何身份可用）。
      { joinedAt: 1, cwd: "D:/p" },
    ],
  }), "utf8");

  const { readTeamConfigSnapshot, readGlobalRosterWorkers: countWorkers, resolveLeadNames } =
    await jiti.import("@/lib/agent-teams-swimlane-store.ts");

  const snapshot = await readTeamConfigSnapshot("team-x");
  assert.deepEqual(
    snapshot.members.map((member) => [member.agentId, member.name]),
    [["m-lead", "team-lead"], ["m-only-id", "m-only-id"], ["only-name", "only-name"]],
    "单边缺失用另一边兜底，只有两边都空才丢",
  );
  // lead 判定链仍然只排除真 lead（现有语义不被兜底改写）。
  assert.deepEqual([...resolveLeadNames(snapshot)], ["team-lead"]);

  // 无法识别的条目阻断配额 admission，但旧查看仍可读取可识别条目。
  await assert.rejects(countWorkers(), /roster evidence/);
  const configPath = join(dir, "config.json");
  const raw = JSON.parse(await readFile(configPath, "utf8"));
  raw.members.pop();
  await writeFile(configPath, JSON.stringify(raw));
  // 修复无身份条目后，单边缺字段的两名成员仍计入配额。
  const { total } = await countWorkers();
  assert.equal(total, 2, "缺 name / 缺 agentId 的成员照样占配额");
});

test("quota requires complete roster evidence and allows a genuinely missing plan", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-roster-evidence-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  assert.equal((await readGlobalRosterWorkers()).total, 0);
  await writeFile(join(root, ".quota.lock"), "{}");
  await mkdir(join(root, ".quota.lock.lock"));
  const dir = join(root, "demo");
  await mkdir(dir);
  await assert.rejects(readGlobalRosterWorkers(), /roster evidence/);
  const config = join(dir, "config.json");
  const good = { name: "demo", members: [{ name: "team-lead" }, { name: "a" }] };
  await writeFile(config, JSON.stringify(good));
  assert.equal((await readGlobalRosterWorkers()).total, 1);
  await writeFile(config, JSON.stringify({ ...good, members: [...good.members, null] }));
  await assert.rejects(readGlobalRosterWorkers(), /roster evidence/);
  await writeFile(config, JSON.stringify(good));
  const plan = join(dir, "plan.json");
  await writeFile(plan, "{broken");
  await assert.rejects(readGlobalRosterWorkers(), /roster evidence/);
  await writeFile(plan, JSON.stringify({ state: "running", members: [{}] }));
  await assert.rejects(readGlobalRosterWorkers(), /roster evidence/);
  await writeFile(plan, JSON.stringify({ state: "running", members: [{ name: "b" }] }));
  assert.equal((await readGlobalRosterWorkers()).total, 2);
  await writeFile(plan, JSON.stringify({ state: "draft", members: [{ name: "b" }] }));
  assert.equal((await readGlobalRosterWorkers()).total, 1);
});

test("B5: applyTeamMemberModelChanges syncs running plan.members and approvedSnapshot runtime", async (t) => {
  const { mkdtemp, mkdir, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), `pi-team-b5-${process.pid}-`));
  const prevDir = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (prevDir === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = prevDir;
    await rm(root, { recursive: true, force: true });
  });

  const teamDir = join(root, "b5-team");
  await mkdir(teamDir, { recursive: true });
  const planId = "11111111-1111-4111-8111-111111111111";
  const memberObj = {
    id: "m1",
    name: "alice",
    agentType: "worker",
    prompt: "do work",
    runtime: { providerId: "old-prov", modelId: "old-model" },
    runtimeSource: "agent",
  };
  await writeFile(join(teamDir, "config.json"), JSON.stringify({
    name: "b5-team",
    createdAt: 1,
    leadAgentId: "team-lead",
    members: [
      { agentId: "team-lead", name: "team-lead", joinedAt: 1, cwd: root },
      { agentId: "m1", name: "alice", joinedAt: 1, cwd: root, providerId: "old-prov", model: "old-model" },
    ],
  }), "utf8");
  await writeFile(join(teamDir, "plan.json"), JSON.stringify({
    schemaVersion: 1,
    planId,
    sessionId: "lead-s",
    teamName: "b5-team",
    incarnationId: "inc-1",
    state: "running",
    revision: 2,
    workDir: root,
    leaderRuntime: { providerId: "openai", modelId: "gpt-4.1" },
    members: [memberObj],
    tasks: [],
    approvedSnapshot: {
      revision: 1,
      approvedAt: 1,
      approvedBy: "human",
      requestId: "req-1",
      leaderRuntime: { providerId: "openai", modelId: "gpt-4.1" },
      members: [memberObj],
      tasks: [],
    },
    createdAt: 1,
    updatedAt: 1,
  }), "utf8");

  const { applyTeamMemberModelChanges } = await jiti.import("@/lib/agent-teams-swimlane-store.ts");
  const out = await applyTeamMemberModelChanges({
    teamName: "b5-team",
    updates: [{ memberId: "m1", provider: "new-prov", modelId: "new-model" }],
    deliver: async () => ({ kind: "unavailable" }),
  });
  assert.equal(out.teamExists, true);
  assert.equal(out.results[0].status, "saved");

  const savedPlan = JSON.parse(await readFile(join(teamDir, "plan.json"), "utf8"));
  assert.equal(savedPlan.members[0].runtime.providerId, "new-prov");
  assert.equal(savedPlan.members[0].runtime.modelId, "new-model");
  assert.equal(savedPlan.members[0].runtimeSource, "human");
  assert.equal(savedPlan.approvedSnapshot.members[0].runtime.providerId, "new-prov");
  assert.equal(savedPlan.approvedSnapshot.members[0].runtime.modelId, "new-model");
});

async function scopedFixture(t, { lifecycle = BASE_LIFECYCLE, running = false } = {}) {
  const { createHash } = await import("node:crypto");
  const config = { ...structuredClone(BASE_CONFIG), leadSessionId: "lead-s", leadAgentId: "team-lead" };
  const incarnationId = createHash("sha256").update(JSON.stringify([
    config.name, config.leadSessionId, config.createdAt,
  ])).digest("hex");
  const identity = { incarnationId, leadSessionId: "lead-s" };
  const member = { id: "m-a", name: "a", agentType: "worker", prompt: "work",
    runtime: { providerId: "old-provider", modelId: "old-model" }, runtimeSource: "agent" };
  const plan = {
    schemaVersion: 1, teamName: "demo", planId: "11111111-1111-4111-8111-111111111111",
    sessionId: "lead-s", incarnationId, revision: 1, state: running ? "running" : "draft",
    workDir: "D:/proj", leaderRuntime: { providerId: "p", modelId: "lead" },
    createdAt: 1, updatedAt: 1, members: [member], tasks: [],
    ...(running ? { approvedSnapshot: { revision: 1, approvedAt: 1, approvedBy: "human",
      requestId: "req-1", leaderRuntime: { providerId: "p", modelId: "lead" }, members: [member], tasks: [] } } : {}),
  };
  return { ...(await setupTeam(t, { config, lifecycle, plan })), config, plan, identity };
}
const scopedUpdate = (memberId) => ({ memberId, provider: "new-provider", modelId: "new-model" });

test("scoped model PATCH rejects stale config even when old plan still carries original incarnation", async (t) => {
  const { configPath, config, identity } = await scopedFixture(t);
  const recreated = { ...config, createdAt: 2 };
  await writeFile(configPath, JSON.stringify(recreated));
  let called = false;
  const outcome = await applyTeamMemberModelChanges({
    teamName: "demo", identity, updates: [scopedUpdate("m-a")],
    deliver: async () => { called = true; return { kind: "applied" }; },
  });
  assert.equal(outcome.conflict, true);
  assert.equal(outcome.results[0].status, "failed");
  assert.equal(called, false);
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), recreated);
});

test("scope replacement during first live send rejects later sends and never writes replacement config or plan", async (t) => {
  const { dir, configPath, config, plan, identity } = await scopedFixture(t, {
    lifecycle: { ...BASE_LIFECYCLE, members: { ...BASE_LIFECYCLE.members, b: { name: "b", sessionId: "s-b", status: "running" } } },
    running: true,
  });
  const replacement = { ...config, createdAt: 5, leadSessionId: "new-lead" };
  const replacementPlan = { ...plan, planId: "replacement", incarnationId: "new-inc", sessionId: "new-lead" };
  const calls = [];
  const outcome = await applyTeamMemberModelChanges({
    teamName: "demo", identity, updates: [scopedUpdate("m-a"), scopedUpdate("m-b")],
    deliver: async (session) => {
      calls.push(session);
      await writeFile(configPath, JSON.stringify(replacement));
      await writeFile(join(dir, "plan.json"), JSON.stringify(replacementPlan));
      return { kind: "applied" };
    },
  });
  assert.equal(outcome.conflict, true);
  assert.deepEqual(calls, ["s-a"]);
  assert.deepEqual(outcome.results.map((r) => r.status), ["uncertain", "failed"]);
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), replacement);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "plan.json"), "utf8")), replacementPlan);
});

test("scope member removal during delivery cannot resurrect original config member via stale plan", async (t) => {
  const { configPath, config, identity, dir, plan } = await scopedFixture(t, { running: true });
  const removed = { ...config, members: config.members.filter((member) => member.agentId !== "m-a") };
  const outcome = await applyTeamMemberModelChanges({
    teamName: "demo", identity, updates: [scopedUpdate("m-a")],
    deliver: async () => { await writeFile(configPath, JSON.stringify(removed)); return { kind: "applied" }; },
  });
  assert.equal(outcome.conflict, true);
  assert.equal(outcome.results[0].status, "uncertain");
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), removed);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "plan.json"), "utf8")), plan);
});

test("same team but replacement lifecycle generation during delivery is conflict", async (t) => {
  const lifecycle = { version: 1, members: { a: { name: "a", status: "running", sessionId: "s-a", generation: 1 } } };
  const { dir, configPath, config, identity } = await scopedFixture(t, { lifecycle });
  const outcome = await applyTeamMemberModelChanges({
    teamName: "demo", identity, updates: [scopedUpdate("m-a")],
    deliver: async () => {
      await writeFile(join(dir, "lifecycle.json"), JSON.stringify({ version: 1, members: {
        a: { ...lifecycle.members.a, sessionId: "s-a-new", generation: 2 },
      } }));
      return { kind: "applied" };
    },
  });
  assert.equal(outcome.conflict, true);
  assert.equal(outcome.results[0].status, "uncertain");
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), config);
});

test("valid scoped model edit retains same-gen running plan B5 and records runtime", async (t) => {
  const { dir, configPath, identity } = await scopedFixture(t, { running: true });
  const outcome = await applyTeamMemberModelChanges({
    teamName: "demo", identity, updates: [scopedUpdate("m-a")],
    deliver: async () => ({ kind: "applied" }),
  });
  assert.equal(outcome.conflict, undefined, JSON.stringify(outcome));
  assert.equal(outcome.results[0].status, "applied");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(memberOf(config, "m-a").model, "new-model");
  const plan = JSON.parse(await readFile(join(dir, "plan.json"), "utf8"));
  assert.equal(plan.members[0].runtime.modelId, "new-model");
  assert.equal(plan.approvedSnapshot.members[0].runtime.modelId, "new-model");
});

test("running plan writer scoped guard refuses current replacement and never falls back to archive", async (t) => {
  const { dir, plan, identity } = await scopedFixture(t, { running: true });
  const originalPath = join(dir, "plan.json");
  const archivePath = join(dir, `plan-${plan.planId}.json`);
  await writeFile(archivePath, JSON.stringify(plan));
  const replacement = { ...plan, planId: "22222222-2222-4222-8222-222222222222" };
  await writeFile(originalPath, JSON.stringify(replacement));
  const engine = await jiti.import("@/lib/team-engine");
  await assert.rejects(() => engine.setRunningMemberRuntime("demo", plan.planId, "m-a",
    { providerId: "new", modelId: "new" }, undefined, {
      incarnationId: identity.incarnationId, sessionId: identity.leadSessionId,
      memberName: "a", verify: async () => {},
    }), /identity changed/);
  assert.deepEqual(JSON.parse(await readFile(archivePath, "utf8")), plan);
  assert.deepEqual(JSON.parse(await readFile(originalPath, "utf8")), replacement);
});

test("scoped plan-only member removed during model delivery is never appended to config", async (t) => {
  const lifecycle = { version: 1, members: { c: { name: "c", status: "running", sessionId: "s-c", generation: 1 } } };
  const { dir, configPath, config, plan, identity } = await scopedFixture(t, { lifecycle });
  const planWithMember = { ...plan, members: [...plan.members, { id: "p-c", name: "c", agentType: "worker" }] };
  await writeFile(join(dir, "plan.json"), JSON.stringify(planWithMember));
  const outcome = await applyTeamMemberModelChanges({
    teamName: "demo", identity, updates: [scopedUpdate("p-c")],
    deliver: async () => {
      await writeFile(join(dir, "plan.json"), JSON.stringify(plan));
      return { kind: "applied" };
    },
  });
  assert.equal(outcome.conflict, true);
  assert.equal(outcome.results[0].status, "uncertain");
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), config);
});
