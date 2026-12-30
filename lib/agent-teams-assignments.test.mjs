import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

const {
  dispatchAssignment,
  AssignmentConflictError,
  AssignmentNotFoundError,
  isValidTicketId,
} = await jiti.import("@/lib/agent-teams-assignments.ts");

let root;
let teamDir;
let previousDir;
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-teams-assign-"));
  previousDir = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  teamDir = join(root, "demo");
  await mkdir(join(teamDir, "tickets"), {recursive: true});
  await writeFile(join(teamDir, "config.json"), JSON.stringify({name:"demo", members:[]}));
});
test.afterEach(async () => {
  if (previousDir === undefined) delete process.env.PI_TEAM_DIR;
  else process.env.PI_TEAM_DIR = previousDir;
  await rm(root, { recursive: true, force: true });
});

function writeTicket(id, body) {
  return writeFile(join(teamDir, "tickets", `${id}.json`), `${JSON.stringify(body, null, 2)}\n`, "utf8");
}

async function readTicket(id) {
  return JSON.parse(await readFile(join(teamDir, "tickets", `${id}.json`), "utf8"));
}

async function readSidecar(id) {
  return JSON.parse(await readFile(join(teamDir, "tickets", `${id}.dispatch.json`), "utf8"));
}

function makeDeps(overrides = {}) {
  return {
    teamDir,
    rawTeamName: "demo",
    memberNames: ["alice", "bob", "carol"],
    now: () => Date.now(),
    uuid: () => Math.random().toString(36).slice(2, 10),
    send: async () => ({ outcome: "woken" }),
    ...overrides,
  };
}

async function seedTicket(id, assignments = []) {
  await mkdir(join(teamDir, "tickets"), { recursive: true });
  await writeTicket(id, {
    schemaVersion: 1,
    id,
    teamName: "demo",
    subject: `工单 ${id}`,
    status: "open",
    createdBy: "team-lead",
    createdAt: 1,
    updatedAt: 1,
    assignments, mandates: [], subscribers: [], thread: [], dependsOn: [], dependents: [],
  });
}

const SENT = [];

test.beforeEach(() => {
  SENT.length = 0;
});

test("首次分配：写归属 + sidecar + 投递（删掉 send 必红的判别载体）", async () => {
  await seedTicket("t1", []);
  const deps = makeDeps({
    send: async (to, body) => {
      SENT.push({ to, body });
      return { outcome: "injected" };
    },
  });
  const result = await dispatchAssignment(deps, { action: "assign", clientRequestId: "req-1", ticketId: "t1", toMember: "alice" });
  assert.equal(result.ok, true);
  assert.equal(result.assignment.assignee, "alice");
  assert.deepEqual(SENT.map((item) => item.to), ["alice"], "投递必须发生");
  assert.match(SENT[0].body, /Pi Web 人工调度/);
  const ticket = await readTicket("t1");
  assert.equal(ticket.assignments[0].status, "pending");
  const sidecar = await readSidecar("t1");
  assert.equal(sidecar.records[0].clientRequestId, "req-1");
  assert.equal(sidecar.records[0].outcome, "injected");
});

test("同 clientRequestId 精确指纹重试：不新建、不重发（skipped）", async () => {
  await seedTicket("t2", []);
  const deps = makeDeps({
    send: async (to) => {
      SENT.push({ to });
      return { outcome: "woken" };
    },
  });
  await dispatchAssignment(deps, { action: "assign", clientRequestId: "req-2", ticketId: "t2", toMember: "bob", note: "加油" });
  SENT.length = 0;
  const retry = await dispatchAssignment(deps, { action: "assign", clientRequestId: "req-2", ticketId: "t2", toMember: "bob", note: "加油" });
  assert.deepEqual(SENT, [], "已交付的重试不得重新 send（防邮箱重复文本）");
  assert.deepEqual(retry.delivery, { to: "bob", skipped: "already-delivered" });
  const ticket = await readTicket("t2");
  assert.equal(ticket.assignments.length, 1, "不重复新建 assignment");
});

test("同 clientRequestId 改参数 ⇒ 409；failed 重试 ⇒ 重发；多记录并存", async () => {
  await seedTicket("t3", []);
  const deps = makeDeps({
    send: async (to) => {
      SENT.push({ to });
      return { outcome: "failed", error: "背压" };
    },
  });
  await dispatchAssignment(deps, { action: "assign", clientRequestId: "req-3", ticketId: "t3", toMember: "alice" });
  await assert.rejects(
    dispatchAssignment(deps, { action: "assign", clientRequestId: "req-3", ticketId: "t3", toMember: "bob" }),
    (error) => error instanceof AssignmentConflictError && /参数不同/.test(error.message),
  );
  // failed 重试：重发（writeToMailbox 失败未落盘，无重复风险）。
  SENT.length = 0;
  const deps2 = makeDeps({
    send: async (to) => {
      SENT.push({ to });
      return { outcome: "injected" };
    },
  });
  const retried = await dispatchAssignment(deps2, { action: "assign", clientRequestId: "req-3", ticketId: "t3", toMember: "alice" });
  assert.deepEqual(SENT.map((item) => item.to), ["alice"]);
  assert.equal(retried.delivery.outcome, "injected");

  // 多记录：同票第二次调度（另一个 clientRequestId），旧记录不被擦。
  const deps3 = makeDeps({ send: async () => ({ outcome: "woken" }) });
  // 先把票里既有 assignment 结束语义交给 reassign 场景测试；这里走第二张票验证多记录。
  await seedTicket("t3b", []);
  await dispatchAssignment(deps3, { action: "assign", clientRequestId: "req-3b", ticketId: "t3b", toMember: "carol" });
  const sidecar = await readSidecar("t3b");
  assert.equal(sidecar.records.length, 1);
});

test("重发前校验状态：assignment running / ended ⇒ 409；pending ⇒ 照常重发", async () => {
  // 投递失败（sidecar 停在 failed/pending-send）不代表成员没收到——崩溃窗口里邮箱可能
  // 已落盘并被领取执行。盲重发会重复投递，故 status 不再是 pending 时拒绝（对齐改派口径）。
  await seedTicket("t-resend", []);
  const failed = makeDeps({ send: async () => ({ outcome: "failed", error: "背压" }) });
  await dispatchAssignment(failed, { action: "assign", clientRequestId: "req-r", ticketId: "t-resend", toMember: "alice" });
  assert.equal((await readTicket("t-resend")).assignments[0].status, "pending", "失败后仍 pending");

  // 模拟崩溃窗口里消息已送达并被领取执行。
  let ticket = await readTicket("t-resend");
  ticket.assignments[0].status = "running";
  await writeTicket("t-resend", ticket);
  await assert.rejects(
    dispatchAssignment(makeDeps(), { action: "assign", clientRequestId: "req-r", ticketId: "t-resend", toMember: "alice" }),
    (error) => error instanceof AssignmentConflictError && /正在执行/.test(error.message),
    "running 的派活拒绝重发",
  );

  // 模拟成员已完工。
  ticket = await readTicket("t-resend");
  ticket.assignments[0].status = "ended";
  await writeTicket("t-resend", ticket);
  await assert.rejects(
    dispatchAssignment(makeDeps(), { action: "assign", clientRequestId: "req-r", ticketId: "t-resend", toMember: "alice" }),
    (error) => error instanceof AssignmentConflictError && /已结束/.test(error.message),
    "ended 的派活拒绝重发",
  );

  // pending 时重发照常放行（回归：既有 failed 重试路径不受影响）。
  ticket = await readTicket("t-resend");
  ticket.assignments[0].status = "pending";
  await writeTicket("t-resend", ticket);
  SENT.length = 0;
  const retried = await dispatchAssignment(
    makeDeps({
      send: async (to) => {
        SENT.push({ to });
        return { outcome: "woken" };
      },
    }),
    { action: "assign", clientRequestId: "req-r", ticketId: "t-resend", toMember: "alice" },
  );
  assert.deepEqual(SENT.map((item) => item.to), ["alice"], "pending 时重发必须投递");
  assert.equal(retried.delivery.outcome, "woken");
});

test("改派：旧 pending ⇒ ended+cancelled、新 pending、投递给新人；running ⇒ 409", async () => {
  await seedTicket("t4", [
    { id: "assign-old", assignee: "bob", status: "pending", createdAt: 1, updatedAt: 42 },
  ]);
  const deps = makeDeps({
    send: async (to) => {
      SENT.push({ to });
      return { outcome: "woken" };
    },
  });
  const result = await dispatchAssignment(deps, {
    action: "reassign", clientRequestId: "req-4", ticketId: "t4", assignmentId: "assign-old", toMember: "carol", expectedUpdatedAt: 42, note: "换人",
  });
  assert.equal(result.assignment.assignee, "carol");
  assert.deepEqual(SENT.map((item) => item.to), ["carol"]);
  const ticket = await readTicket("t4");
  const oldOne = ticket.assignments.find((item) => item.id === "assign-old");
  const newOne = ticket.assignments.find((item) => item.id === result.assignment.id);
  assert.equal(oldOne.status, "ended");
  assert.equal(oldOne.outcome, "cancelled");
  assert.equal(newOne.status, "pending");

  // running ⇒ 409（双主）。
  await seedTicket("t5", [{ id: "assign-run", assignee: "bob", status: "running", createdAt: 1, updatedAt: 7 }]);
  await assert.rejects(
    dispatchAssignment(deps, { action: "reassign", clientRequestId: "req-5", ticketId: "t5", assignmentId: "assign-run", toMember: "carol", expectedUpdatedAt: 7 }),
    (error) => error instanceof AssignmentConflictError && /双主/.test(error.message),
  );
});

test("expectedUpdatedAt 代际不符 ⇒ 409；首次分配遇活跃派活 ⇒ 409；toMember 不在名册 ⇒ 404", async () => {
  await seedTicket("t6", [{ id: "a1", assignee: "bob", status: "pending", createdAt: 1, updatedAt: 42 }]);
  const deps = makeDeps();
  await assert.rejects(
    dispatchAssignment(deps, { action: "reassign", clientRequestId: "req-6", ticketId: "t6", assignmentId: "a1", toMember: "carol", expectedUpdatedAt: 41 }),
    (error) => error instanceof AssignmentConflictError && /代际不匹配/.test(error.message),
  );
  await assert.rejects(
    dispatchAssignment(deps, { action: "assign", clientRequestId: "req-7", ticketId: "t6", toMember: "carol" }),
    (error) => error instanceof AssignmentConflictError && /未结束的派活/.test(error.message),
  );
  await assert.rejects(
    dispatchAssignment(deps, { action: "assign", clientRequestId: "req-8", ticketId: "t6", toMember: "ghost" }),
    (error) => error instanceof AssignmentNotFoundError && /不在团队名册/.test(error.message),
  );
});

test("票属团队核对：teamName 不符 ⇒ 409；ticketId 非法 ⇒ false", async () => {
  await mkdir(join(teamDir, "tickets"), { recursive: true });
  await writeTicket("t-other", { id: "t-other", teamName: "elsewhere", subject: "别的团队", status: "open", assignments: [] });
  const deps = makeDeps();
  await assert.rejects(
    dispatchAssignment(deps, { action: "assign", clientRequestId: "req-9", ticketId: "t-other", toMember: "alice" }),
    (error) => error instanceof AssignmentConflictError && /不属于团队/.test(error.message),
  );
  assert.equal(isValidTicketId("../escape"), false);
  assert.equal(isValidTicketId("ok-ticket.1"), true);
});

test("多记录幂等：同票 assign A → reassign B → 重试 A ⇒ 复用 A 原 assignment、0 send、不碰 B", async () => {
  await seedTicket("t-multi", []);
  const deps = makeDeps({
    send: async (to) => {
      SENT.push({ to });
      return { outcome: "woken" };
    },
  });
  await dispatchAssignment(deps, { action: "assign", clientRequestId: "mA", ticketId: "t-multi", toMember: "alice" });
  // 改派给 bob（结束 alice 的 assignment）。
  const ticket1 = await readTicket("t-multi");
  const aId = ticket1.assignments.find((item) => item.assignee === "alice").id;
  await dispatchAssignment(deps, {
    action: "reassign", clientRequestId: "mB", ticketId: "t-multi", assignmentId: aId, toMember: "bob", expectedUpdatedAt: ticket1.assignments.find((item) => item.assignee === "alice").updatedAt,
  });
  const sendCountBefore = SENT.length;
  // 重试 A（旧 clientRequestId）：必须复用 A 原 assignment、不重新 send、不新建。
  const retry = await dispatchAssignment(deps, { action: "assign", clientRequestId: "mA", ticketId: "t-multi", toMember: "alice" });
  assert.deepEqual(SENT.slice(sendCountBefore), [], "旧请求重试不得重新 send");
  assert.equal(retry.assignment.assignee, "alice", "复用 A 原 assignment");
  const ticket2 = await readTicket("t-multi");
  assert.equal(ticket2.assignments.filter((item) => item.assignee === "alice").length, 1, "不新建 A 的 assignment");
  assert.equal(ticket2.assignments.filter((item) => item.assignee === "bob").length, 1, "B 不受影响");
  const sidecar = await readSidecar("t-multi");
  assert.equal(sidecar.records.length, 2, "两条调度记录并存");
});

test("投递在途、抛错或收到未知回执时，不重发或改派", async () => {
  for (const mode of ["throw", "unknown"]) {
    const ticketId = "ambiguous-" + mode;
    await seedTicket(ticketId);
    const input = { action: "assign", clientRequestId: "request", ticketId, toMember: "alice" };
    let sends = 0;
    const deps = makeDeps({ send: async () => {
      sends++;
      if (mode === "throw") throw Error("receipt lost");
      return { outcome: "invalid" };
    } });
    for (let retry = 0; retry < 2; retry++) {
      await assert.rejects(dispatchAssignment(deps, input), /结果未知/);
    }
    const ticket = await readTicket(ticketId);
    const [assignment] = ticket.assignments;
    await assert.rejects(dispatchAssignment(deps, { action: "reassign", ticketId,
      clientRequestId: "other", assignmentId: assignment.id, expectedUpdatedAt: assignment.updatedAt,
      toMember: "bob" }), /结果未知/);
    assert.equal(sends, 1);
    assert.deepEqual(await readTicket(ticketId), ticket);
    assert.equal((await readSidecar(ticketId)).records[0].outcome, "pending-send");
  }
});

test("明确失败的重试先把占位持久化，模拟另一进程同时读取也不能再发", async () => {
  const ticketId = "retry-lease";
  await seedTicket(ticketId);
  const input = { action: "assign", clientRequestId: "request", ticketId, toMember: "alice" };
  await dispatchAssignment(makeDeps({send: async () => ({outcome: "failed"})}), input);
  let sends = 0;
  const deps = makeDeps({ send: async () => {
    sends++;
    assert.equal((await readSidecar(ticketId)).records[0].outcome, "pending-send");
    // A different queue identity for the same physical directory models the disk lock between processes.
    await assert.rejects(dispatchAssignment(makeDeps({teamDir: teamDir + "/.", send: async () => {
      sends++; return {outcome: "woken"};
    }}), input), /结果未知/);
    return { outcome: "woken" };
  }});
  assert.equal((await dispatchAssignment(deps, input)).delivery.outcome, "woken");
  assert.equal(sends, 1);
});

test("损坏或错位的调度账本不允许修改票或发送消息", async () => {
  const ticketId = "invalid-journal";
  await seedTicket(ticketId);
  const before = await readTicket(ticketId);
  let sends = 0;
  const input = {action: "assign", ticketId, toMember: "alice", clientRequestId: "new"};
  const filename = join(teamDir, "tickets", ticketId + ".dispatch.json");
  const record = {action: "assign", ticketId, assignmentId: "a", replacedAssignmentId: "",
    clientRequestId: "old", toMember: "bob", expectedUpdatedAt: null, note: "", outcome: "buffered"};
  for (const value of ["{", "null", "{}", '{"records":[null]}',
    JSON.stringify({records: [record, record]}),
    JSON.stringify({records: [{...record, ticketId: "another"}]}),
    JSON.stringify({records: [{...record, outcome: "bogus"}]})]) {
    await writeFile(filename, value);
    await assert.rejects(dispatchAssignment(makeDeps({send: async () => {sends++; return {outcome: "injected"};}}), input), /记录损坏/);
    assert.deepEqual(await readTicket(ticketId), before);
    assert.equal(await readFile(filename, "utf8"), value);
  }
  assert.equal(sends, 0);
});

test("roster null ⇒ 中止派发；roster 新鲜名册生效，不额外唤醒邮箱已落盘的消息", async () => {
  await seedTicket("t-fresh", []);
  // roster 注入且返回 null ⇒ 中止（不回退 memberNames 快照）。
  const depsNull = makeDeps({
    roster: async () => null,
  });
  await assert.rejects(
    dispatchAssignment(depsNull, { action: "assign", clientRequestId: "r-null", ticketId: "t-fresh", toMember: "alice" }),
    (error) => error instanceof AssignmentNotFoundError && /名册已不可读/.test(error.message),
  );
  const untouched = await readTicket("t-fresh");
  assert.equal(untouched.assignments.length, 0, "中止不得写票");

  // revived/buffered 已持久化邮件，不得脱离总线直接注入正文。
  await seedTicket("t-fresh2", []);
  const wakeTargets = [];
  const depsFresh = makeDeps({
    send: async () => ({ outcome: "revived" }),
    wake: async (sessionId) => {
      wakeTargets.push(sessionId);
      return true;
    },
    memberSessionId: () => "stale-session",
    roster: async () => ({
      names: ["alice", "bob"],
      members: [{ name: "alice", sessionId: "fresh-session" }],
    }),
  });
  const fresh = await dispatchAssignment(depsFresh, { action: "assign", clientRequestId: "r-fresh", ticketId: "t-fresh2", toMember: "alice" });
  assert.equal(fresh.delivery.outcome, "revived");
  assert.deepEqual(wakeTargets, [], "复活回执不触发第二次正文注入");

  await seedTicket("t-buffered");
  const buffered = await dispatchAssignment({...depsFresh, send: async () => ({outcome: "buffered"})}, { action: "assign", clientRequestId: "r-buffered", ticketId: "t-buffered", toMember: "alice" });
  assert.equal(buffered.delivery.outcome, "buffered");
  assert.match(buffered.warnings[0], /等待成员恢复/);
  assert.deepEqual(wakeTargets, [], "缓冲回执不绕过总线领取邮件");

  // 成员被删（rosterMembers 未命中 toMember）⇒ 不回退旧 sessionId、不 wake。
  await seedTicket("t-fresh3", []);
  const depsGone = makeDeps({
    send: async () => ({ outcome: "revived" }),
    wake: async (sessionId) => {
      wakeTargets.push(sessionId);
      return true;
    },
    memberSessionId: () => "stale-session",
    roster: async () => ({
      names: ["bob"],
      members: [{ name: "bob", sessionId: "sess-bob" }],
    }),
  });
  await assert.rejects(
    dispatchAssignment(depsGone, { action: "assign", clientRequestId: "r-gone", ticketId: "t-fresh3", toMember: "alice" }),
    (error) => error instanceof AssignmentNotFoundError && /不在团队名册/.test(error.message),
  );
});

test("返工第15项：不存在票 ⇒ 404 且 tickets 目录零残留（无 {} 占位文件）", async () => {
  const deps = makeDeps();
  await assert.rejects(
    dispatchAssignment(deps, { action: "assign", clientRequestId: "r-nope", ticketId: "t-nope", toMember: "alice" }),
    (error) => error instanceof AssignmentNotFoundError && /不存在/.test(error.message),
  );
  // 零残留：tickets 目录里不得出现 t-nope.json 或 t-nope.dispatch.json（.lock 由
  // proper-lockfile 清理；即便瞬时残留锁目录也不算票据残留——只断言 json/sidecar）。
  const { readdir } = await import("node:fs/promises");
  const names = (await readdir(join(teamDir, "tickets"))).filter((name) => name.startsWith("t-nope"));
  assert.deepEqual(names, [], `不得残留 t-nope 任何文件，实际: ${JSON.stringify(names)}`);
  // 同样不产生可被后续请求误读的空票。
  const deps2 = makeDeps();
  await assert.rejects(
    dispatchAssignment(deps2, { action: "assign", clientRequestId: "r-nope-2", ticketId: "t-nope", toMember: "alice" }),
    (error) => error instanceof AssignmentNotFoundError,
    "第二次请求仍须 404，不得因残留文件变 409",
  );
});

test("返工第15项回归：正常票加锁/派发/幂等/改派不回归", async () => {
  await seedTicket("t-lock", []);
  const deps = makeDeps({
    send: async (to) => {
      SENT.push({ to });
      return { outcome: "injected" };
    },
  });
  const result = await dispatchAssignment(deps, { action: "assign", clientRequestId: "r-lock", ticketId: "t-lock", toMember: "alice" });
  assert.equal(result.ok, true);
  assert.equal(result.delivery.outcome, "injected");
  await dispatchAssignment(deps, { action: "assign", clientRequestId: "r-lock", ticketId: "t-lock", toMember: "alice" });
  const ticket = await readTicket("t-lock");
  assert.equal(ticket.assignments.length, 1, "幂等不重复新建");
});

test("不能把损坏的工单归属当作无主，或对不匹配的归属复用成功回执", async () => {
  const ticketId = "broken-owner";
  const input = {action:"assign", clientRequestId:"id", toMember:"alice", ticketId};
  await seedTicket(ticketId, [null]);
  const before = await readTicket(ticketId);
  const deps = makeDeps({send: async () => {throw Error("must not send");}});
  await assert.rejects(dispatchAssignment(deps, input), /归属记录损坏/);
  assert.deepEqual(await readTicket(ticketId), before);
  await seedTicket(ticketId);
  await dispatchAssignment(makeDeps(), input);
  const ticket = await readTicket(ticketId);
  ticket.assignments[0].assignee = "bob";
  await writeTicket(ticketId, ticket);
  await assert.rejects(dispatchAssignment(deps, input), /工单归属不一致/);
});

test("准备态意图：同一显式请求可恢复跨文件写入，改派不重复结束旧归属", async () => {
  const { createHash } = await import("node:crypto");
  const fingerprint = (ticket) => createHash("sha256").update(JSON.stringify(ticket)).digest("hex");
  for (const action of ["assign", "reassign"]) {
    for (const crash of ["before-ticket", "after-ticket", "changed"]) {
      const ticketId = `prepared-${action}-${crash}`;
      const old = { id: "old", assignee: "bob", status: "pending", createdAt: 1, updatedAt: 42 };
      await seedTicket(ticketId, action === "reassign" ? [old] : []);
      const original = await readTicket(ticketId);
      const next = structuredClone(original);
      if (action === "reassign") Object.assign(next.assignments[0], {
        status: "ended", outcome: "cancelled", result: "note", updatedAt: 50,
      });
      next.updatedAt = 51;
      next.assignments.push({ id: "assign-new", assignee: "alice", status: "pending", createdAt: 51, updatedAt: 51 });
      const prepared = { clientRequestId: "r", action, ticketId, assignmentId: "assign-new", toMember: "alice",
        replacedAssignmentId: action === "reassign" ? "old" : "", note: "note",
        expectedUpdatedAt: action === "reassign" ? 42 : null, outcome: "prepared",
        prepared: {before: fingerprint(original), after: fingerprint(next), assignedAt: 51, replacedAt: action === "reassign" ? 50 : null} };
      const filename = join(teamDir, "tickets", ticketId + ".dispatch.json");
      await writeFile(filename, JSON.stringify({ records: [prepared] }));
      if (crash === "after-ticket") await writeTicket(ticketId, next);
      if (crash === "changed") await writeTicket(ticketId, {...original, subject: "updated externally"});
      const input = {clientRequestId:"r", action, ticketId, toMember:"alice", note:"note",
        ...(action === "reassign" ? {assignmentId:"old", expectedUpdatedAt:42} : {})};
      let sends = 0;
      const deps = makeDeps({ send: async () => {
        sends++;
        assert.deepEqual(await readTicket(ticketId), next);
        assert.equal((await readSidecar(ticketId)).records[0].outcome, "pending-send");
        return {outcome:"injected"};
      }});
      const before = await readTicket(ticketId);
      await assert.rejects(dispatchAssignment(deps, {...input, clientRequestId:"different"}), /未完成的工单归属写入/);
      assert.deepEqual(await readTicket(ticketId), before);
      if (crash === "changed") {
        await assert.rejects(dispatchAssignment(deps, input), /未完成的工单归属写入/);
        assert.deepEqual(await readTicket(ticketId), before);
        assert.deepEqual((await readSidecar(ticketId)).records, [prepared]);
        assert.equal(sends, 0);
      } else {
        assert.equal((await dispatchAssignment(deps, input)).delivery.outcome, "injected");
        assert.equal((await dispatchAssignment(deps, input)).delivery.skipped, "already-delivered");
        assert.deepEqual(await readTicket(ticketId), next);
        assert.equal(sends, 1);
        assert.equal((await readSidecar(ticketId)).records[0].prepared, undefined);
      }
    }
  }
});

test("扣住内建引擎的列表锁：依赖未结束/成员正在运行时不派单，归属写入提高列表 revision", async () => {
  const { readTicketsRevision, claimTicket } = await jiti.import("@/lib/team-engine/teamTickets.ts");
  await seedTicket("dependency");
  await seedTicket("blocked");
  const blocked = await readTicket("blocked");
  blocked.dependsOn = ["dependency"];
  await writeTicket("blocked", blocked);
  const req = {action:"assign", clientRequestId:"r", ticketId:"blocked", toMember:"alice"};
  let sent = 0;
  const deps = makeDeps({send: async () => {sent++; return {outcome:"injected"};}});
  await assert.rejects(dispatchAssignment(deps, req), /未完成的依赖/);
  assert.equal(await readTicketsRevision("demo"), 0);
  blocked.dependsOn=["missing"];
  await writeTicket("blocked",blocked);
  await assert.rejects(dispatchAssignment(deps,req),/未完成的依赖/);
  const claim=await claimTicket("demo","blocked","bob");
  assert.equal(claim.ok,false);assert.deepEqual(claim.blockingIds,["missing"]);
  assert.equal(await readTicketsRevision("demo"),0);assert.equal(sent,0);
  blocked.dependsOn=["dependency"];
  await writeTicket("blocked",blocked);
  const dependency = await readTicket("dependency");
  dependency.status = "ended";
  dependency.assignments=[{id:"legacy-active",assignee:"carol",status:"running",createdAt:1,updatedAt:1}];
  await writeTicket("dependency", dependency);
  await assert.rejects(dispatchAssignment(deps,req),/未完成的依赖/);
  const legacyClaim=await claimTicket("demo","blocked","bob");
  assert.equal(legacyClaim.ok,false);assert.deepEqual(legacyClaim.blockingIds,["dependency"]);
  assert.equal(await readTicketsRevision("demo"),0);assert.equal(sent,0);
  assert.deepEqual(await readTicket("dependency"),dependency);
  await assert.rejects(readSidecar("blocked"),{code:"ENOENT"});
  // A legitimate failed settlement is still a closed dependency, not
  // an acceptance verdict. No automatic retry from an unknown receipt.
  dependency.assignments[0]={...dependency.assignments[0],status:"ended",outcome:"failed"};
  await writeTicket("dependency",dependency);
  await seedTicket("busy");
  assert.equal((await claimTicket("demo", "busy", "alice")).ok, true);
  const before = await readTicketsRevision("demo");
  await assert.rejects(dispatchAssignment(deps, req), /正在执行其他未结束工单/);
  assert.equal(sent, 0);
  assert.equal(await readTicketsRevision("demo"), before);
  const busy = await readTicket("busy");
  busy.status = "ended";
  await writeTicket("busy", busy);
  await assert.rejects(dispatchAssignment(deps, req), /正在执行其他未结束工单/);
  const stillBusy=await claimTicket("demo","blocked","alice");
  assert.equal(stillBusy.ok,false);assert.equal(stillBusy.reason,"agent_busy");
  assert.equal(await readTicketsRevision("demo"),before);assert.equal(sent,0);
  assert.deepEqual(await readTicket("busy"),busy);
  await assert.rejects(readSidecar("blocked"),{code:"ENOENT"});
  busy.assignments[0]={...busy.assignments[0],status:"ended",outcome:"cancelled"};
  await writeTicket("busy",busy);
  await dispatchAssignment(deps, req);
  assert.equal(await readTicketsRevision("demo"), before + 1);
  assert.equal(sent, 1);
  await dispatchAssignment(deps, req);
  assert.equal(await readTicketsRevision("demo"), before + 1);
  assert.equal(sent, 1);
  await assert.rejects(claimTicket("demo", "blocked", "bob", { expectedRevision: before }), /版本冲突/);
});

test("definite failed retry cannot bypass another unresolved record or competing active assignment",async()=>{
  const ticketId="t-competing-effect";
  await seedTicket(ticketId,[]);
  const original={action:"assign",clientRequestId:"original",ticketId,toMember:"alice"};
  await dispatchAssignment(makeDeps({send:async()=>({outcome:"failed"})}),original);
  const ticket=await readTicket(ticketId),journal=await readSidecar(ticketId);
  ticket.assignments.push({id:"older",assignee:"bob",status:"ended",outcome:"cancelled",createdAt:1,updatedAt:2});
  journal.records.push({clientRequestId:"unknown",ticketId,assignmentId:"older",toMember:"bob",action:"assign",
    replacedAssignmentId:"",expectedUpdatedAt:null,note:"",outcome:"pending-send"});
  const save=()=>writeFile(join(teamDir,"tickets",ticketId+".dispatch.json"),JSON.stringify(journal));
  await writeTicket(ticketId,ticket);await save();
  let calls=0;const deps=makeDeps({send:async()=>{calls++;return {outcome:"woken"};}});
  await assert.rejects(dispatchAssignment(deps,original),/结果未知/);
  assert.equal(calls,0);assert.deepEqual(await readSidecar(ticketId),journal);
  journal.records[1].outcome="failed";await save();
  ticket.assignments[1].status="running";await writeTicket(ticketId,ticket);
  await assert.rejects(dispatchAssignment(deps,original),/其他未结束/);
  assert.equal(calls,0);
  ticket.assignments[1].status="ended";await writeTicket(ticketId,ticket);
  assert.equal((await dispatchAssignment(deps,original)).delivery.outcome,"woken");
  assert.equal(calls,1);
});

test("request-local effect cache revalidates changed ticket, never admits stale worker progress",async()=>{
  const ticketId="t-effect-cache";
  await seedTicket(ticketId,[]);
  let admitted=false;
  const deps=makeDeps({send:async(_to,_body,_summary,guard)=>{
    await guard();await guard(); // unchanged fingerprints reuse verified pair
    const note=await readTicket(ticketId);
    note.description="Unrelated note changed";
    await writeTicket(ticketId,note);
    await guard(); // a changed fingerprint causes actual read + valid recheck
    note.assignments[0].status="running";
    await writeTicket(ticketId,note);
    await guard(); // must reject, not use verified stale pending row
    admitted=true;
    return {outcome:"woken"};
  }});
  const input={action:"assign",clientRequestId:"cache",ticketId,toMember:"alice"};
  await assert.rejects(dispatchAssignment(deps,input),/结果未知/);
  assert.equal(admitted,false);
  assert.equal((await readSidecar(ticketId)).records[0].outcome,"pending-send");
  assert.equal((await readTicket(ticketId)).assignments[0].status,"running");
});
