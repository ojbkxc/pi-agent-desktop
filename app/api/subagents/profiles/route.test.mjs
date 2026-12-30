import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";
import { fileSymlinkSkip, linkDirectory } from "../../../../scripts/test-platform.mjs";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-subagent-route-global-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT, PATCH, DELETE } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../../lib/file-access.ts");
const { parseFrontmatter } = await jiti.import("../../../../lib/frontmatter.ts");

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

function profile(overrides = {}) {
  return {
    name: "api-test-agent",
    displayName: "API test agent",
    description: "Used by route tests",
    systemPrompt: "Return a concise result.",
    tools: [],
    loadSkills: true,
    loadExtensions: true,
    inheritContext: false,
    runInBackground: true,
    enabled: true,
    ...overrides,
  };
}

function jsonRequest(method, body) {
  return new Request("http://localhost/api/subagents/profiles", {
    method,
    // The guard reads Host; undici only sets it from the URL when the Request
    // goes through fetch, so the handler-level call needs it explicitly.
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify(body),
  });
}

test("profile PUT and PATCH retain authored named/empty skills, activation and foreign fields", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "skill-route-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
  const file = join(cwd, ".pi", "agents", "api-test-agent.md");
  for (const authored of ['"review, audit"', '[review, audit]', '[]', 'none']) {
    await writeFile(file, `---\nskills: ${authored}\nload_skills: false\nextensions: custom-extension\nforeign: retain-me\n---\nPrompt`);
    for (const enabled of [false, true]) {
      const response = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "api-test-agent", enabled }));
      assert.equal(response.status, 200);
      const saved = (await response.json()).profile;
      // `none` is a switch spelling, kept in step with load_skills like main does, not a list.
      assert.deepEqual(saved.skills, authored === '[]' ? [] : authored === 'none' ? undefined : ["review", "audit"]);
      assert.equal(saved.loadSkills, false);
      const put = await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: { ...saved, description: "Unrelated edit" } }));
      assert.equal(put.status, 200);
      const text = await readFile(file, "utf8");
      assert.match(text, /foreign: retain-me/);
      assert.match(text, /extensions: custom-extension/);
      const stored = parseFrontmatter(text).data.skills;
      if (authored === '"review, audit"') assert.equal(stored, "review, audit");
      if (authored === '[review, audit]') assert.deepEqual(stored, ["review", "audit"]);
      if (authored === 'none') assert.equal(stored, false);
      if (authored === '[]') assert.deepEqual(stored, []);
    }
  }
});

test("profile PUT narrows malformed skill lists instead of enabling all skills", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "skill-route-invalid-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [skills, want] of [["review", ["review"]], [[42], []], [[""], []], [["review", "", " audit "], ["review", "audit"]]]) {
    const response = await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ skills }) }));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).profile.skills, want);
  }
});

test("profile PUT persists each codemode choice in global and project profiles", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "codemode-route-save-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const name = "codemode-save-agent";
  t.after(() => rm(join(testAgentDir, "agents", `${name}.md`), { force: true }));

  for (const scope of ["global", "project"]) {
    const file = join(scope === "global" ? testAgentDir : join(cwd, ".pi"), "agents", `${name}.md`);
    for (const codemode of ["on", "off", "inherit"]) {
      await t.test(`${scope}: ${codemode}`, async () => {
        const response = await PUT(jsonRequest("PUT", { cwd, scope, profile: profile({ name, codemode }) }));
        assert.equal(response.status, 200);
        const saved = (await response.json()).profile;
        assert.equal(saved.codemode, codemode);
        assert.equal(saved.scope, scope);
        assert.deepEqual(saved.tools, []);
        assert.equal(parseFrontmatter(await readFile(file, "utf8")).data.codemode, codemode);

        const listed = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
        assert.equal(listed.status, 200);
        const source = (await listed.json()).profiles.find((item) => item.name === name && item.scope === scope);
        assert.equal(source.codemode, codemode);
        assert.deepEqual(source.tools, []);
      });
    }
  }
});

test("profile PUT defaults an omitted codemode to off", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "codemode-route-default-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const name = "codemode-default-agent";
  t.after(() => rm(join(testAgentDir, "agents", `${name}.md`), { force: true }));

  for (const scope of ["global", "project"]) {
    const file = join(scope === "global" ? testAgentDir : join(cwd, ".pi"), "agents", `${name}.md`);
    // Older API clients omit the field, including when updating an existing explicit choice.
    for (const existing of [false, true]) {
      if (existing) {
        const response = await PUT(jsonRequest("PUT", { cwd, scope, profile: profile({ name, codemode: "on" }) }));
        assert.equal(response.status, 200);
      }
      const response = await PUT(jsonRequest("PUT", { cwd, scope, profile: profile({ name }) }));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).profile.codemode, "off");
      assert.equal(parseFrontmatter(await readFile(file, "utf8")).data.codemode, "off");
    }
  }
});

test("profile PATCH retains codemode when toggling global and project profiles", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "codemode-route-toggle-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const name = "codemode-toggle-agent";
  t.after(() => rm(join(testAgentDir, "agents", `${name}.md`), { force: true }));

  for (const scope of ["global", "project"]) {
    const dir = join(scope === "global" ? testAgentDir : join(cwd, ".pi"), "agents");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${name}.md`);
    for (const [authored, expected] of [["on", "on"], ["off", "off"], ["inherit", "inherit"], [undefined, "off"], [true, "on"], [false, "off"]]) {
      await t.test(`${scope}: authored ${String(authored)}`, async () => {
        const codemodeLine = authored === undefined ? "" : `codemode: ${authored}\n`;
        await writeFile(file, `---\n${codemodeLine}tools: read, ext:codegraph/search\nextensions: all\nisolation: worktree\ncolor: teal\npersist_session: true\nforeign: retain-me\n---\nOriginal prompt`);
        for (const enabled of [false, true]) {
          const response = await PATCH(jsonRequest("PATCH", { cwd, scope, name, enabled }));
          assert.equal(response.status, 200);
          const saved = (await response.json()).profile;
          assert.equal(saved.codemode, expected);
          assert.equal(saved.enabled, enabled);
          const { data, rest } = parseFrontmatter(await readFile(file, "utf8"));
          assert.equal(data.codemode, authored);
          assert.equal(data.enabled, enabled);
          assert.equal(data.foreign, "retain-me");
          assert.equal(data.isolation, "worktree");
          assert.equal(data.color, "teal");
          assert.equal(data.persist_session, true);
          assert.ok(String(data.tools).includes("ext:codegraph/search"));
          assert.equal(data.extensions, "all");
          assert.equal(rest.trim(), "Original prompt");

          const listed = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
          assert.equal(listed.status, 200);
          const source = (await listed.json()).profiles.find((item) => item.name === name && item.scope === scope);
          assert.equal(source.codemode, expected);
          assert.equal(source.enabled, enabled);
        }
      });
    }
  }
});

test("profile PUT rejects invalid codemode without creating or overwriting files", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "codemode-route-invalid-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const name = "codemode-invalid-agent";
  t.after(() => rm(join(testAgentDir, "agents", `${name}.md`), { force: true }));
  const invalidValues = [null, true, false, 0, 1, "", "auto", "ON", "OFF", "INHERIT", " on ", [], ["on"], {}];

  for (const scope of ["global", "project"]) {
    const file = join(scope === "global" ? testAgentDir : join(cwd, ".pi"), "agents", `${name}.md`);
    for (const existing of [false, true]) {
      let original;
      if (existing) {
        const response = await PUT(jsonRequest("PUT", { cwd, scope, profile: profile({ name, codemode: "off" }) }));
        assert.equal(response.status, 200);
        original = await readFile(file, "utf8");
      }
      for (const codemode of invalidValues) {
        const response = await PUT(jsonRequest("PUT", { cwd, scope, profile: profile({ name, codemode }) }));
        assert.equal(response.status, 400, `${scope}: ${JSON.stringify(codemode)}`);
        assert.deepEqual(await response.json(), { error: "codemode must be one of: inherit, on, off" });
        if (existing) assert.equal(await readFile(file, "utf8"), original);
        else assert.equal(existsSync(file), false);
      }
    }
  }
});

test("profiles route creates, lists, and deletes a project profile", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-route-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const putResponse = await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile() }));
  const putBody = await putResponse.json();
  assert.equal(putResponse.status, 200);
  assert.equal(putBody.profile.scope, "project");
  assert.deepEqual(putBody.profile.tools, []);
  assert.equal(putBody.profile.loadSkills, true);
  assert.equal(putBody.profile.loadExtensions, true);
  const source = await readFile(join(cwd, ".pi", "agents", "api-test-agent.md"), "utf8");
  assert.match(source, /tools: none/);
  assert.match(source, /load_skills: true/);
  assert.match(source, /load_extensions: true/);

  const getResponse = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
  const getBody = await getResponse.json();
  assert.equal(getResponse.status, 200);
  const listedProfile = getBody.profiles.find((item) => item.name === "api-test-agent");
  assert.deepEqual(listedProfile.tools, []);
  assert.equal(listedProfile.loadSkills, true);
  assert.equal(listedProfile.loadExtensions, true);

  const deleteResponse = await DELETE(jsonRequest("DELETE", { cwd, scope: "project", name: "api-test-agent" }));
  assert.equal(deleteResponse.status, 200);
  assert.deepEqual(await deleteResponse.json(), { ok: true });

  const afterDelete = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
  const afterDeleteBody = await afterDelete.json();
  assert.equal(afterDeleteBody.profiles.some((item) => item.name === "api-test-agent"), false);
});

test("profiles route keeps same-name global and project profiles independently editable", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-route-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let response = await PUT(jsonRequest("PUT", {
    cwd,
    scope: "global",
    profile: profile({ description: "Global profile" }),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).profile.scope, "global");
  assert.match(await readFile(join(testAgentDir, "agents", "api-test-agent.md"), "utf8"), /Global profile/);

  response = await PUT(jsonRequest("PUT", {
    cwd,
    scope: "project",
    profile: profile({ description: "Project profile" }),
  }));
  assert.equal(response.status, 200);

  response = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
  const sources = (await response.json()).profiles
    .filter((item) => item.name === "api-test-agent")
    .sort((a, b) => a.scope.localeCompare(b.scope));
  assert.deepEqual(sources.map((item) => item.scope), ["global", "project"]);
  assert.deepEqual(sources.map((item) => item.description), ["Global profile", "Project profile"]);

  response = await PATCH(jsonRequest("PATCH", {
    cwd,
    scope: "global",
    name: "api-test-agent",
    enabled: false,
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).profile.enabled, false);
  response = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
  const toggledSources = (await response.json()).profiles.filter((item) => item.name === "api-test-agent");
  assert.equal(toggledSources.find((item) => item.scope === "global").enabled, false);
  assert.equal(toggledSources.find((item) => item.scope === "global").description, "Global profile");
  assert.equal(toggledSources.find((item) => item.scope === "global").loadSkills, true);
  assert.equal(toggledSources.find((item) => item.scope === "global").loadExtensions, true);
  assert.equal(toggledSources.find((item) => item.scope === "project").enabled, true);

  response = await DELETE(jsonRequest("DELETE", { cwd, scope: "project", name: "api-test-agent" }));
  assert.equal(response.status, 200);
  response = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
  assert.deepEqual(
    (await response.json()).profiles.filter((item) => item.name === "api-test-agent").map((item) => item.scope),
    ["global"],
  );

  response = await DELETE(jsonRequest("DELETE", { cwd, scope: "global", name: "api-test-agent" }));
  assert.equal(response.status, 200);
});

test("profiles route toggles a built-in through settings.json without writing a profile file", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-route-"));
  allowFileRoot(cwd);
  t.after(async () => {
    await PATCH(jsonRequest("PATCH", { cwd, scope: "builtin", name: "explore", enabled: true }));
    await rm(cwd, { recursive: true, force: true });
  });

  let response = await PATCH(jsonRequest("PATCH", { cwd, scope: "builtin", name: "Explore", enabled: false }));
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.equal(body.profile.scope, "builtin");
  assert.equal(body.profile.enabled, false);
  assert.equal(body.profile.filePath, undefined);
  assert.deepEqual(
    JSON.parse(await readFile(join(testAgentDir, "agents", "settings.json"), "utf8")).disabledBuiltIns,
    ["explore"],
  );
  assert.equal(existsSync(join(testAgentDir, "agents", "explore.md")), false);

  response = await GET(new Request(`http://localhost/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`));
  const builtIns = (await response.json()).profiles.filter((item) => item.scope === "builtin");
  assert.equal(builtIns.find((item) => item.name === "explore").enabled, false);
  assert.equal(builtIns.filter((item) => item.enabled).length, builtIns.length - 1);

  response = await PATCH(jsonRequest("PATCH", { cwd, scope: "builtin", name: "explore", enabled: true }));
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(body.profile.enabled, true);
  assert.deepEqual(
    JSON.parse(await readFile(join(testAgentDir, "agents", "settings.json"), "utf8")).disabledBuiltIns,
    [],
  );

  response = await PATCH(jsonRequest("PATCH", { cwd, scope: "builtin", name: "not-a-built-in", enabled: false }));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Agent profile not found" });
});

test("profiles route rejects missing paths, malformed profiles, and unsafe names", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-route-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let response = await GET(new Request("http://localhost/api/subagents/profiles"));
  assert.equal(response.status, 400);

  response = await PUT(jsonRequest("PUT", { cwd, scope: "project" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "profile required" });

  response = await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ name: "../escape" }) }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Agent name may contain only/);

  response = await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ thinking: "extreme" }) }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Invalid thinking level/);

  response = await DELETE(jsonRequest("DELETE", { cwd, scope: "project" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "name required" });

  response = await PUT(jsonRequest("PUT", { cwd, scope: "workspace", profile: profile() }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "scope must be global or project" });

  response = await PUT(jsonRequest("PUT", { cwd, scope: "builtin", profile: profile() }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "scope must be global or project" });

  response = await PATCH(jsonRequest("PATCH", { cwd, scope: "workspace", name: "explore", enabled: false }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "scope must be global, project, or builtin" });

  response = await DELETE(jsonRequest("DELETE", { cwd, scope: "builtin", name: "Explore" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "scope must be global or project" });

  response = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "missing", enabled: false }));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Agent profile not found" });

  response = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "api-test-agent" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "enabled required" });
});

test("profile activation edits only the unique catalogue source, not its logical name's filename", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-source-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "custom-file.md");
  const unrelated = join(dir, "reviewer.md");
  const authored = "\uFEFF---\r\nname: reviewer\r\nenabled: true # toggle\r\ntools: [read, write, 'ext:reviewer']\r\ndisallowed_tools: [write]\r\nforeign: {enabled: true, policy: preserve}\r\n---\r\n\r\n  Exact authored body.  \r\n";
  const other = "---\nname: another-profile\ntools: none\n---\nOTHER PROFILE\n";
  await writeFile(file, authored);
  await writeFile(unrelated, other);
  const result = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "reviewer", enabled: false }));
  assert.equal(result.status, 200);
  const saved = (await result.json()).profile;
  assert.equal(saved.filePath, file);
  assert.equal(saved.enabled, false);
  assert.deepEqual(saved.tools, ["read"]);
  assert.equal(await readFile(file, "utf8"), authored.replace("enabled: true # toggle", "enabled: false # toggle"));
  assert.equal(await readFile(unrelated, "utf8"), other);
  const noop = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "reviewer", enabled: false }));
  assert.equal(noop.status, 200);
  assert.equal(await readFile(file, "utf8"), authored.replace("enabled: true # toggle", "enabled: false # toggle"));
  const { resolveSubagentProfile } = await jiti.import("../../../../lib/subagents.ts");
  const { trustProject } = await jiti.import("../../../../lib/project-trust.ts");
  trustProject(cwd, testAgentDir);
  assert.equal(resolveSubagentProfile(cwd, "reviewer"), undefined);
  const enabled = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "reviewer", enabled: true }));
  assert.equal(enabled.status, 200);
  assert.equal(await readFile(file, "utf8"), authored);
  assert.deepEqual(resolveSubagentProfile(cwd, "reviewer").tools, ["read"]);
  assert.equal(resolveSubagentProfile(cwd, "reviewer").systemPrompt, "Exact authored body.");
});

test("profile activation refuses ambiguous same-scope names without changing either source", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-duplicate-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const a = join(dir, "a.md"), b = join(dir, "b.md");
  const one = "---\nname: duplicate\nenabled: true\n---\nONE";
  const two = "---\nname: DUPLICATE\nenabled: false\n---\nTWO";
  await writeFile(a, one); await writeFile(b, two);
  const result = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "duplicate", enabled: false }));
  assert.equal(result.status, 409);
  assert.equal(await readFile(a, "utf8"), one);
  assert.equal(await readFile(b, "utf8"), two);
  assert.equal(existsSync(join(dir, "duplicate.md")), false);
});

test("profile activation preserves plain Markdown and refuses malformed or ambiguous YAML", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-format-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "plain.md");
  const body = "  Keep whitespace.  \r\n";
  await writeFile(file, body);
  const toggle = (enabled) => PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "plain", enabled }));
  assert.equal((await toggle(true)).status, 200);
  assert.equal(await readFile(file, "utf8"), body);
  assert.equal((await toggle(false)).status, 200);
  assert.equal(await readFile(file, "utf8"), "---\r\nenabled: false\r\n---\r\n" + body);
  for (const [text, status] of [
    ["---\nname: plain\nenabled: [invalid\n---\nORIGINAL", 400],
    ["---\nname: plain\n nested: [invalid\n---\nORIGINAL", 400],
    ["---\n{name: plain, enabled: true}\n---\nORIGINAL", 409],
    ["---\nname: plain\nenabled: 'true'\n---\nORIGINAL", 409],
  ]) {
    await writeFile(file, text);
    assert.equal((await toggle(false)).status, status, text);
    assert.equal(await readFile(file, "utf8"), text);
  }
});

test("profile activation cannot follow a project directory into an outside profile root", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-allowed-"));
  const outside = await mkdtemp(join(tmpdir(), "profile-outside-"));
  allowFileRoot(cwd);
  t.after(() => Promise.all([rm(cwd, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  const file = join(outside, "foreign.md");
  const source = "---\nname: foreign\nenabled: true\n---\nOUTSIDE";
  await writeFile(file, source);
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await linkDirectory(outside, join(cwd, ".pi", "agents"));
  const result = await PATCH(jsonRequest("PATCH", { cwd, scope: "project", name: "foreign", enabled: false }));
  assert.equal(result.status, 404);
  assert.equal(await readFile(file, "utf8"), source);
  const unapproved = await PATCH(jsonRequest("PATCH", { cwd: outside, scope: "project", name: "foreign", enabled: false }));
  assert.notEqual(unapproved.status, 200);
  for (const method of ["PUT", "DELETE"]) {
    const response = await ({ PUT, DELETE })[method](jsonRequest(method, {
      cwd, scope: "project", name: "foreign", profile: profile({ name: "foreign" }),
    }));
    assert.notEqual(response.status, 200);
  }
  assert.equal(await readFile(file, "utf8"), source);
});

test("save and delete an authored alias address its catalogue file, not a different logical profile", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-edit-source-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const target = join(dir, "custom-file.md");
  const occupied = join(dir, "reviewer.md");
  const authored = "---\nname: reviewer\ntools: [read, write]\ndisallowed_tools: [write]\nforeign: preserve\n---\nORIGINAL";
  const other = "---\nname: another-profile\ntools: none\n---\nOTHER";
  await writeFile(target, authored);
  await writeFile(occupied, other);
  const result = await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({
    name: "reviewer", tools: ["read", "write"], systemPrompt: "Explicit edited prompt",
  }) }));
  assert.equal(result.status, 200);
  const saved = (await result.json()).profile;
  assert.equal(saved.filePath, target);
  assert.deepEqual(saved.tools, ["read"], "readback must expose effective tool admission, not a requested denied tool");
  assert.equal(await readFile(occupied, "utf8"), other);
  const updated = parseFrontmatter(await readFile(target, "utf8"));
  assert.equal(updated.data.foreign, "preserve");
  assert.deepEqual(updated.data.disallowed_tools, ["write"]);
  assert.equal(updated.rest.trim(), "Explicit edited prompt");
  const { resolveSubagentProfile } = await jiti.import("../../../../lib/subagents.ts");
  const { trustProject } = await jiti.import("../../../../lib/project-trust.ts");
  trustProject(cwd, testAgentDir);
  assert.deepEqual(resolveSubagentProfile(cwd, "reviewer"), saved);
  assert.equal((await DELETE(jsonRequest("DELETE", { cwd, scope: "project", name: "reviewer" }))).status, 200);
  assert.equal(existsSync(target), false);
  assert.equal(await readFile(occupied, "utf8"), other);
  assert.equal(resolveSubagentProfile(cwd, "reviewer"), undefined);
  // The old filename is still occupied by someone else. A stale delete must not remove it.
  const stale = await DELETE(jsonRequest("DELETE", { cwd, scope: "project", name: "reviewer" }));
  assert.equal(stale.status, 409);
  assert.equal(await readFile(occupied, "utf8"), other);
  assert.equal((await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ name: "reviewer" }) }))).status, 409);
  assert.equal(await readFile(occupied, "utf8"), other);
});

test("save and delete refuse duplicate catalogue identities, not just activation", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-edit-duplicate-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const one = "---\nname: duplicate\n---\nONE";
  const two = "---\nname: DUPLICATE\n---\nTWO";
  await writeFile(join(dir, "one.md"), one);
  await writeFile(join(dir, "two.md"), two);
  assert.equal((await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ name: "duplicate" }) }))).status, 409);
  assert.equal((await DELETE(jsonRequest("DELETE", { cwd, scope: "project", name: "duplicate" }))).status, 409);
  assert.equal(await readFile(join(dir, "one.md"), "utf8"), one);
  assert.equal(await readFile(join(dir, "two.md"), "utf8"), two);
  assert.equal(existsSync(join(dir, "duplicate.md")), false);
});

test("save and delete fail closed on an occupied symlink or dangling filename", { skip: fileSymlinkSkip }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-edit-link-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const actual = join(cwd, "other.md");
  const content = "---\nname: other\n---\nUNCHANGED";
  await writeFile(actual, content);
  for (const [name, destination] of [["linked", actual], ["dangling", join(cwd, "missing.md")]]) {
    const file = join(dir, `${name}.md`);
    await symlink(destination, file, "file");
    const save = await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ name }) }));
    assert.equal(save.status, 409);
    const remove = await DELETE(jsonRequest("DELETE", { cwd, scope: "project", name }));
    assert.equal(remove.status, 409);
  }
  assert.equal(await readFile(actual, "utf8"), content);
  assert.equal(existsSync(join(cwd, "missing.md")), false);
});

test("malformed profile bytes cannot be replaced or deleted under their fallback filename", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-edit-malformed-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "broken.md");
  const content = "---\nname: [broken\n---\nUNCHANGED";
  await writeFile(file, content);
  assert.equal((await PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ name: "broken" }) }))).status, 400);
  assert.equal((await DELETE(jsonRequest("DELETE", { cwd, scope: "project", name: "broken" }))).status, 400);
  assert.equal(await readFile(file, "utf8"), content);
});

test("an oversized save cannot create a profile the mutation path would refuse to reopen", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "profile-edit-cap-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, ".pi", "agents", "limited.md");
  const save = (systemPrompt) => PUT(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ name: "limited", systemPrompt }) }));
  assert.equal((await save("x".repeat(1_048_576))).status, 400);
  assert.equal(existsSync(file), false);
  assert.equal((await save("before")).status, 200);
  const original = await readFile(file, "utf8");
  assert.equal((await save("x".repeat(1_048_576))).status, 400);
  assert.equal(await readFile(file, "utf8"), original);
});
