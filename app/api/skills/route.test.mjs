import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = realpathSync.native(await mkdtemp(join(tmpdir(), "pi-web-skills-route-")));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const home = join(root, "home");
const builtin = join(root, "builtin");
const previous = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_AGENT_HOME", "HOME", "USERPROFILE", "PI_OFFLINE", "PI_WEB_BUILTIN_SKILLS_DIR", "XDG_STATE_HOME"].map((name) => [name, process.env[name]]));
for (const dir of [agentDir, cwd, home, builtin]) await mkdir(dir, { recursive: true });
await writeFile(join(root, ".git"), "gitdir: nowhere");
Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, PI_AGENT_HOME: home, HOME: home, USERPROFILE: home, PI_OFFLINE: "1", PI_WEB_BUILTIN_SKILLS_DIR: builtin, XDG_STATE_HOME: home });
const originalFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = async () => { fetches++; throw new Error("unexpected fixture network call"); };

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET, PATCH } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { ProjectTrustStore } = await jiti.import("@earendil-works/pi-coding-agent");
allowFileRoot(cwd);
allowFileRoot(builtin);
const trustStore = new ProjectTrustStore(agentDir);

after(async () => {
  assert.equal(fetches, 0);
  globalThis.fetch = originalFetch;
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

async function writeSkill(dir, name, frontmatter = "") {
  const filePath = join(dir, name, "SKILL.md");
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(filePath, `---\nname: ${name}\n${frontmatter}description: ${name} skill\n---\n\n# ${name}\n`);
  return filePath;
}

async function getSkills(workspace = cwd) {
  const result = await GET(new Request(`http://localhost/api/skills?cwd=${encodeURIComponent(workspace)}`, { headers: { host: "localhost" } }));
  assert.equal(result.status, 200, await result.clone().text());
  return (await result.json()).skills;
}
const fakeKey = "A".repeat(43);
async function patchSkills(body, { supplyReview = true } = {}) {
  if (supplyReview) {
    body = { cwd, ...body };
    const listed = await getSkills(body.cwd);
    const keyFor = (path) => listed.find((skill) => skill.filePath === path)?.toggleKey ?? fakeKey;
    if (typeof body.filePath === "string" && body.toggleKey === undefined) body.toggleKey = keyFor(body.filePath);
    if (Array.isArray(body.filePaths) && body.toggleKeys === undefined) {
      body.toggleKeys = Object.fromEntries(body.filePaths.filter((path) => typeof path === "string").map((path) => [path, keyFor(path)]));
    }
  }
  return PATCH(new Request("http://localhost/api/skills", {
    method: "PATCH",
    headers: { "content-type": "application/json", Host: "localhost" },
    body: JSON.stringify(body),
  }));
}

test("a batch hides every listed skill and reports each file on its own", async () => {
  const skillsDir = join(agentDir, "skills");
  const visible = await writeSkill(skillsDir, "visible");
  const hidden = await writeSkill(skillsDir, "hidden", "disable-model-invocation: true\n");
  const outside = await writeSkill(join(root, "outside"), "outside");
  const missing = join(skillsDir, "missing", "SKILL.md");
  const hiddenBefore = await stat(hidden);
  const outsideBefore = await readFile(outside, "utf8");

  const response = await patchSkills({
    filePaths: [visible, hidden, outside, missing, visible],
    disableModelInvocation: true,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    results: [
      { filePath: visible },
      { filePath: hidden },
      { filePath: outside, error: "Access denied" },
      { filePath: missing, error: "file not found" },
    ],
  });
  assert.equal(
    await readFile(visible, "utf8"),
    "---\ndisable-model-invocation: true\nname: visible\ndescription: visible skill\n---\n\n# visible\n",
  );
  // A skill already hidden is not rewritten, and a refused one is untouched.
  assert.equal((await stat(hidden)).mtimeMs, hiddenBefore.mtimeMs);
  assert.equal(await readFile(outside, "utf8"), outsideBefore);
});

test("a batch keeps going past a skill whose frontmatter cannot be edited", async () => {
  const skillsDir = join(agentDir, "skills");
  const hidden = await writeSkill(skillsDir, "to-show", "disable-model-invocation: true\n");
  const unsupported = join(skillsDir, "unsupported", "SKILL.md");
  await mkdir(join(skillsDir, "unsupported"), { recursive: true });
  // Parsed as frontmatter, but the key sits on a flow-mapping line the surgical
  // editor refuses to rewrite.
  await writeFile(unsupported, "---\n{ name: unsupported, description: a fixture skill, disable-model-invocation: true }\n---\nbody\n");

  const response = await patchSkills({ filePaths: [unsupported, hidden], disableModelInvocation: false });
  const { results } = await response.json();

  assert.equal(response.status, 200);
  assert.match(results[0].error, /unsupported frontmatter formatting/);
  assert.deepEqual(results[1], { filePath: hidden });
  assert.doesNotMatch(await readFile(hidden, "utf8"), /disable-model-invocation/);
});

test("a single-skill toggle keeps its original response shape", async () => {
  const skill = await writeSkill(join(agentDir, "skills"), "single");

  const response = await patchSkills({ filePath: skill, disableModelInvocation: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  assert.match(await readFile(skill, "utf8"), /disable-model-invocation: true/);

  const refused = await patchSkills({ filePath: join(root, "outside", "outside", "SKILL.md"), disableModelInvocation: true });
  assert.equal(refused.status, 403);
});

test("a malformed batch is rejected before any file is edited", async () => {
  const skill = await writeSkill(join(agentDir, "skills"), "untouched");
  const before = await readFile(skill, "utf8");

  assert.equal((await patchSkills({ filePaths: [skill, 42], disableModelInvocation: true })).status, 400);
  assert.equal((await patchSkills({ filePaths: skill, disableModelInvocation: true })).status, 400);
  assert.equal((await patchSkills({ filePaths: [skill], disableModelInvocation: "yes" })).status, 400);
  assert.equal(await readFile(skill, "utf8"), before);
});

test("only markdown files are edited, however they are named in the request", async () => {
  // auth.json and settings.json sit inside the agent dir, which the route
  // allows; a frontmatter block at their top would break them.
  const authPath = join(agentDir, "auth.json");
  const auth = JSON.stringify({ provider: { type: "api_key", key: "test" } });
  await mkdir(agentDir, { recursive: true });
  await writeFile(authPath, auth);

  const single = await patchSkills({ filePath: authPath, disableModelInvocation: true });
  assert.equal(single.status, 400);
  const batch = await patchSkills({ filePaths: [authPath], disableModelInvocation: true });
  assert.deepEqual(await batch.json(), { results: [{ filePath: authPath, error: "Not a skill file" }] });
  assert.equal(await readFile(authPath, "utf8"), auth);
});

test("a skill under the cc-haha root (~/.claude/skills) is editable", async () => {
  // The runtime loads ~/.claude/skills as an additional skill root (lib/cc-haha-skills.ts);
  // the panel must allow edits there too, or toggling a cc-haha skill would 403.
  const previousHome = process.env.PI_AGENT_HOME;
  const ccHome = join(root, "cc-home");
  process.env.PI_AGENT_HOME = ccHome;
  try {
    const filePath = await writeSkill(join(ccHome, ".claude", "skills"), "from-cc-haha");
    const response = await patchSkills({ filePath, disableModelInvocation: true });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true });
    assert.match(await readFile(filePath, "utf8"), /disable-model-invocation: true/);
  } finally {
    if (previousHome === undefined) delete process.env.PI_AGENT_HOME;
    else process.env.PI_AGENT_HOME = previousHome;
  }
});

test("single toggles cannot edit ordinary markdown or coerce a nonboolean setting", async () => {
  const ordinary = join(agentDir, "README.md");
  await writeFile(ordinary, "# ordinary notes\n");
  const before = await readFile(ordinary, "utf8");
  const attempted = await patchSkills({ cwd, filePath: ordinary, disableModelInvocation: true, toggleKey: "A".repeat(43) });
  assert.notEqual(attempted.status, 200);
  assert.equal(await readFile(ordinary, "utf8"), before);
  const actual = await writeSkill(join(agentDir, "skills"), "malformed-switch");
  const skillBefore = await readFile(actual, "utf8");
  const invalid = await patchSkills({ cwd, filePath: actual, disableModelInvocation: "yes", toggleKey: "A".repeat(43) });
  assert.equal(invalid.status, 400);
  assert.equal(await readFile(actual, "utf8"), skillBefore);
});


test("a privileged toggle requires an actual workspace and current opaque key", async () => {
  const skill = await writeSkill(join(agentDir, "skills"), "key-required");
  const before = await readFile(skill, "utf8");
  const listed = (await getSkills()).find((entry) => entry.filePath === skill);
  assert.match(listed.toggleKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await patchSkills({ filePath: skill, disableModelInvocation: true }, { supplyReview: false })).status, 400);
  assert.equal((await patchSkills({ cwd, filePath: skill, disableModelInvocation: true }, { supplyReview: false })).status, 400);
  assert.equal((await patchSkills({ cwd, filePath: skill, toggleKey: fakeKey, disableModelInvocation: true }, { supplyReview: false })).status, 409);
  assert.equal(await readFile(skill, "utf8"), before);
  const valid = { cwd, filePath: skill, toggleKey: listed.toggleKey };
  assert.equal((await patchSkills({ ...valid, disableModelInvocation: true }, { supplyReview: false })).status, 200);
  // Atomic file replacement changes inode; the destination identity remains
  // the same, so the same key permits a subsequent toggle of this skill.
  assert.equal((await patchSkills({ ...valid, disableModelInvocation: false }, { supplyReview: false })).status, 200);
  assert.equal(await readFile(skill, "utf8"), before);
});

test("current scope excludes colliding non-selected and revoked project skills", async () => {
  const globalSkill = await writeSkill(join(agentDir, "skills"), "collision");
  const projectSkill = await writeSkill(join(cwd, ".pi", "skills"), "collision");
  trustStore.set(cwd, true);
  const catalogue = await getSkills();
  const picked = catalogue.filter((entry) => entry.name === "collision");
  assert.equal(picked.length, 1, "actual SDK chooses one collision winner");
  const rejectedPath = picked[0].filePath === globalSkill ? projectSkill : globalSkill;
  const rejectedBefore = await readFile(rejectedPath, "utf8");
  const other = await patchSkills({ cwd, filePath: rejectedPath, toggleKey: picked[0].toggleKey, disableModelInvocation: true }, { supplyReview: false });
  assert.equal(other.status, 404);
  assert.equal(await readFile(rejectedPath, "utf8"), rejectedBefore);
  const projectOnly = await writeSkill(join(cwd, ".pi", "skills"), "project-only");
  const issued = (await getSkills()).find((entry) => entry.filePath === projectOnly);
  assert.match(issued.toggleKey, /^[A-Za-z0-9_-]{43}$/);
  trustStore.set(cwd, false);
  const refused = await patchSkills({ cwd, filePath: projectOnly, toggleKey: issued.toggleKey, disableModelInvocation: true }, { supplyReview: false });
  assert.notEqual(refused.status, 200);
  assert.doesNotMatch(await readFile(projectOnly, "utf8"), /disable-model-invocation/);
  trustStore.set(cwd, null);
});

test("stable link is editable but valid retargeted link cannot reuse the old catalogue identity", async (t) => {
  if (process.platform === "win32") return t.skip("file-link privileges vary on Windows");
  const payloads = join(agentDir, "payloads");
  const path = join(agentDir, "skills", "linked", "SKILL.md");
  await mkdir(payloads, { recursive: true });
  await mkdir(join(agentDir, "skills", "linked"), { recursive: true });
  const first = join(payloads, "first.md");
  const second = join(payloads, "second.md");
  const original = "---\nname: linked\ndescription: linked fixture\n---\n# fixture\n";
  await writeFile(first, original);
  await writeFile(second, original);
  await symlink(first, path);
  const issued = (await getSkills()).find((entry) => entry.name === "linked");
  assert.match(issued.toggleKey, /^[A-Za-z0-9_-]{43}$/);
  const request = { cwd, filePath: issued.filePath, toggleKey: issued.toggleKey, disableModelInvocation: true };
  await rm(path);
  await symlink(second, path);
  assert.equal((await patchSkills(request, { supplyReview: false })).status, 409);
  assert.equal(await readFile(first, "utf8"), original);
  assert.equal(await readFile(second, "utf8"), original);
  const renewed = (await getSkills()).find((entry) => entry.name === "linked");
  assert.notEqual(renewed.toggleKey, issued.toggleKey);
  assert.equal((await patchSkills({ ...request, filePath: renewed.filePath, toggleKey: renewed.toggleKey }, { supplyReview: false })).status, 200);
  assert.match(await readFile(second, "utf8"), /disable-model-invocation: true/);
  assert.equal(realpathSync(path), second);
  assert.equal(await readFile(first, "utf8"), original);
});

test("packaged builtin skill is read-only even within an explicitly allowed root", async () => {
  const path = await writeSkill(builtin, "builtin-fixture");
  const listed = (await getSkills()).find((entry) => entry.name === "builtin-fixture");
  assert.equal(listed.builtin, true);
  assert.equal(listed.toggleKey, undefined);
  const result = await patchSkills({ cwd, filePath: path, toggleKey: fakeKey, disableModelInvocation: true }, { supplyReview: false });
  assert.equal(result.status, 403);
  assert.doesNotMatch(await readFile(path, "utf8"), /disable-model-invocation/);
});

test("SDK-recognized user-root and Pi flat Markdown and trusted project skills keep their working switches", async () => {
  const dir = join(home, ".agents", "skills");
  await mkdir(dir, { recursive: true });
  const agentsSkill = await writeSkill(dir, "agents-root");
  const flat = join(agentDir, "skills", "flat.md");
  await writeFile(flat, "---\nname: flat\ndescription: user-root fixture\n---\n# Flat skill\n");
  const project = await writeSkill(join(cwd, ".pi", "skills"), "trusted-toggle");
  trustStore.set(cwd, true);
  try {
    const loaded = await getSkills();
    for (const path of [agentsSkill, flat, project]) {
      const skill = loaded.find((entry) => entry.filePath === path);
      assert.match(skill.toggleKey, /^[A-Za-z0-9_-]{43}$/);
      const changed = await patchSkills({ cwd, filePath: path, toggleKey: skill.toggleKey, disableModelInvocation: true }, { supplyReview: false });
      assert.equal(changed.status, 200);
      assert.match(await readFile(path, "utf8"), /disable-model-invocation: true/);
    }
  } finally {
    trustStore.set(cwd, null);
  }
});

test("a global skill's key cannot be replayed from another workspace", async () => {
  const other = join(root, "another-workspace");
  await mkdir(other);
  allowFileRoot(other);
  const filePath = await writeSkill(join(agentDir, "skills"), "foreign-scope");
  const first = (await getSkills()).find((skill) => skill.filePath === filePath);
  const second = (await getSkills(other)).find((skill) => skill.filePath === filePath);
  assert.notEqual(first.toggleKey, second.toggleKey);
  const stale = await patchSkills({ cwd: other, filePath, toggleKey: first.toggleKey, disableModelInvocation: true }, { supplyReview: false });
  assert.equal(stale.status, 409);
  assert.doesNotMatch(await readFile(filePath, "utf8"), /disable-model-invocation/);
  assert.equal((await patchSkills({ cwd: other, filePath, toggleKey: second.toggleKey, disableModelInvocation: true }, { supplyReview: false })).status, 200);
});

test("oversized catalogue skill remains read-only rather than producing a partial edit", async () => {
  const path = await writeSkill(join(agentDir, "skills"), "oversized");
  const text = await readFile(path, "utf8") + "x".repeat(1024 * 1024);
  await writeFile(path, text);
  const listed = (await getSkills()).find((entry) => entry.filePath === path);
  assert.equal(listed.toggleKey, undefined);
  const response = await patchSkills({ cwd, filePath: path, toggleKey: fakeKey, disableModelInvocation: true }, { supplyReview: false });
  assert.equal(response.status, 413);
  assert.equal(await readFile(path, "utf8"), text);
});
