import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const settings = await jiti.import("./agent-teams-settings.ts");

test("planApprovalMode defaults to review, persists auto, and respects env override", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), `pi-team-settings-${process.pid}-`));
  const settingsPath = join(dir, "settings.json");
  const prevEnv = process.env[settings.TEAM_PLAN_APPROVAL_ENV];
  delete process.env[settings.TEAM_PLAN_APPROVAL_ENV];
  t.after(async () => {
    if (prevEnv === undefined) delete process.env[settings.TEAM_PLAN_APPROVAL_ENV];
    else process.env[settings.TEAM_PLAN_APPROVAL_ENV] = prevEnv;
    await rm(dir, { recursive: true, force: true });
  });

  const def = settings.resolveTeamPlanApprovalMode(settingsPath);
  assert.equal(def.planApprovalMode, "review");
  assert.equal(def.source, "default");
  assert.equal(def.envOverride, null);

  const saved = settings.setTeamPlanApprovalMode("auto", settingsPath);
  assert.equal(saved.planApprovalMode, "auto");
  assert.equal(saved.source, "settings");
  assert.equal(settings.getTeamPlanApprovalMode(settingsPath), "auto");

  process.env[settings.TEAM_PLAN_APPROVAL_ENV] = "review";
  const overridden = settings.resolveTeamPlanApprovalMode(settingsPath);
  assert.equal(overridden.planApprovalMode, "review");
  assert.equal(overridden.source, "env");
  assert.equal(overridden.envOverride, "review");

  assert.throws(() => settings.setTeamPlanApprovalMode("bogus", settingsPath), RangeError);
});
