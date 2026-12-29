import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
const exec = promisify(execFile);

async function runFixture(t, filename, workers) {
  const root = await mkdtemp(join(tmpdir(),"owned-team-compat-smoke-"));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const home = join(root,"home");
  const agent = join(root,"agent");
  const teams = join(root,"teams");
  for (const path of [home,agent,teams]) await mkdir(path);
  // No spread from the caller's environment: only required OS path variables
  // and synthetic runtime locations. No user model credentials or profiles.
  const env = {
    PATH: process.env.PATH ?? "",
    ...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {}),
    ...(process.env.WINDIR ? {WINDIR:process.env.WINDIR} : {}),
    HOME:home,USERPROFILE:home,PI_AGENT_HOME:home,PI_CODING_AGENT_DIR:agent,PI_TEAM_DIR:teams,
    XDG_CONFIG_HOME:join(home,"config"),XDG_DATA_HOME:join(home,"data"),XDG_CACHE_HOME:join(home,"cache"),
    XDG_STATE_HOME:join(home,"state"),APPDATA:join(home,"AppData"),LOCALAPPDATA:join(home,"AppDataLocal"),
    PI_OFFLINE:"1",PI_TEAM_IDLE_TTL_MS:"0",PI_TEAM_HUMAN_PRIORITY:"1",
    PI_TEAM_PLAN_APPROVAL:"auto",PI_TEAM_MAX_MEMBERS:String(workers),PI_TEAM_MAX_GLOBAL_WORKERS:String(workers),
    PI_WEB_TELEMETRY:"0",PI_WEB_DISABLE_TUNNEL:"1",NEXT_TELEMETRY_DISABLED:"1",
  };
  const fixture = fileURLToPath(new URL("../../scripts/fixtures/" + filename,import.meta.url));
  const {stdout} = await exec(process.execPath,[fixture],{env,timeout:170_000,maxBuffer:1024*1024});
  return stdout;
}

test("isolated real built-in engine + faux Pi SDK model: mailbox reconnect, progress, result, explicit review", {timeout: 180_000}, async (t) => {
  const stdout = await runFixture(t, "owned-team-compat-smoke.mjs", 4);
  assert.match(stdout,/one persisted dispatch, one reconnect claim, one faux SDK turn, explicit legacy review; owned acceptance unknown/);
});

test("six concurrent real engine assignments across two teams with shared member names and isolated faux models", {timeout:180_000}, async (t) => {
  const stdout = await runFixture(t, "owned-team-multi-smoke.mjs", 6);
  assert.match(stdout, /six scoped messages, five faux SDK turns, one cancelled assignment, isolated completion and reviews/);
});

test("real pi-team extension create, plan launch and host completion subscription lifecycle", {timeout:180_000}, async (t) => {
  const stdout = await runFixture(t, "owned-team-extension-completion.mjs", 6);
  assert.match(stdout, /real extension launch and completion: early, awaited, reuse, shutdown/);
});

test("two real extension teams recover only recorded completion evidence after registry restart", {timeout:180_000}, async (t) => {
  const stdout = await runFixture(t, "owned-team-completion-recovery.mjs", 4);
  assert.match(stdout,/two team restart: durable scoped receipt, unconfirmed remains unknown, no replay or re-dispatch/);
});
