import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { deriveTeamAttentionItems } = await jiti.import("./agent-teams-attention.ts");

function baseSnapshot(overrides = {}) {
  return {
    team: {
      id: "demo",
      name: "demo",
      description: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      leadSessionId: "lead",
      status: "running",
      incarnationId: "inc-1",
    },
    members: [
      {
        id: "m-lead",
        name: "team-lead",
        role: "orchestrator",
        model: "gpt-4.1",
        providerName: "openai",
        color: "gray",
        status: "running",
        activity: "active",
        isLead: true,
        sessionId: "lead",
        cwd: "/tmp",
        worktreePath: null,
        lastError: null,
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    tickets: [],
    lanes: [],
    flows: [],
    taskAnchors: [],
    messages: [],
    tasks: [],
    generatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("returns empty list for null or healthy snapshot", () => {
  assert.deepEqual(deriveTeamAttentionItems(null), []);
  assert.deepEqual(deriveTeamAttentionItems(baseSnapshot()), []);
});

test("detects circuit_broken, context_limit, member_error, ticket_stalled, and dangling_dep", () => {
  const snap = baseSnapshot({
    members: [
      ...baseSnapshot().members,
      {
        id: "m1",
        name: "alice",
        role: "worker",
        model: null,
        providerName: null,
        color: "blue",
        status: "aborted",
        activity: "idle",
        isLead: false,
        sessionId: "s1",
        cwd: "/tmp",
        worktreePath: null,
        lastError: "boom",
        consecutiveFailures: 3,
        circuitBroken: true,
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "m2",
        name: "bob",
        role: "worker",
        model: null,
        providerName: null,
        color: "green",
        status: "failed",
        activity: "idle",
        isLead: false,
        sessionId: "s2",
        cwd: "/tmp",
        worktreePath: null,
        lastError: "prompt is too long: 210000 tokens",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "m3",
        name: "carol",
        role: "worker",
        model: null,
        providerName: null,
        color: "orange",
        status: "failed",
        activity: "idle",
        isLead: false,
        sessionId: "s3",
        cwd: "/tmp",
        worktreePath: null,
        lastError: "network timeout",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    tickets: [
      {
        id: "t1",
        subject: "Stalled work",
        description: "",
        ownerId: "m3",
        status: "open",
        dependencies: ["missing-dep"],
        assignments: [
          {
            id: "a1",
            status: "running",
            memberId: "m3",
            assignee: "carol",
            sessionId: "s3",
            startedAt: null,
            lastActivityAt: null,
            result: null,
            outcome: null,
          },
        ],
        source: "runtime",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  });

  const items = deriveTeamAttentionItems(snap);
  const kinds = items.map((i) => i.kind);
  assert.ok(kinds.includes("circuit_broken"));
  assert.ok(kinds.includes("context_limit"));
  assert.ok(kinds.includes("member_error"));
  assert.ok(kinds.includes("ticket_stalled"));
  assert.ok(kinds.includes("dangling_dep"));
});
