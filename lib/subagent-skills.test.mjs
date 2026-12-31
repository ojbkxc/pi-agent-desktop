import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DefaultResourceLoader,
  SettingsManager,
  formatSkillsForPrompt as sdkFormatSkillsForPrompt,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
const { createSubagentSkillsBinding, formatSkillsForPrompt } = await createJiti(import.meta.url).import("./subagent-skills.ts");

// Off is pi's `noSkills`: like `pi --no-skills`, it still keeps the skills an extension provides.
test("explicit disable keeps extension-contributed skills, as pi's noSkills does", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skill-extension-off-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "EXTRA.md");
  await writeFile(file, "---\nname: extra\ndescription: extra routing\n---\nEXTRA_BODY");
  const binding = createSubagentSkillsBinding({ loadSkills: false, skills: ["extra"] });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory(), noExtensions: true, ...binding.loaderOptions });
  await loader.reload();
  loader.extendResources({ skillPaths: [{ path: file, metadata: { source: "extension-test", origin: "extension", scope: "user" } }] });
  assert.deepEqual(loader.getSkills().skills.map((skill) => skill.name), ["extra"]);
});

test("named discovery preserves SDK diagnostics while hiding collision winners privately", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skill-diagnostics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const folder of ["first", "second"]) {
    await mkdir(join(dir, "skills", folder), { recursive: true });
    await writeFile(join(dir, "skills", folder, "SKILL.md"), `---\nname: same\ndescription: routing\n---\n${folder}`);
  }
  const ordinary = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory(), noExtensions: true });
  await ordinary.reload();
  const binding = createSubagentSkillsBinding({ loadSkills: true, skills: ["same"] });
  const scoped = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory(), noExtensions: true, ...binding.loaderOptions });
  await scoped.reload();
  assert.ok(ordinary.getSkills().diagnostics.length > 0);
  assert.deepEqual(scoped.getSkills().diagnostics, ordinary.getSkills().diagnostics);
  assert.deepEqual(scoped.getSkills().skills, []);
});

test("local formatSkillsForPrompt matches Pi SDK output", () => {
  const skills = [
    { name: "hidden", description: "not shown", filePath: "/s/hidden/SKILL.md", disableModelInvocation: true },
    { name: "xml&<test>", description: `a "quoted" 'desc' <tag> & more`, filePath: "/s/xml&1/SKILL.md", disableModelInvocation: false },
  ];
  assert.equal(formatSkillsForPrompt([], "read"), sdkFormatSkillsForPrompt([], "read"));
  assert.equal(formatSkillsForPrompt([skills[0]], "read"), sdkFormatSkillsForPrompt([skills[0]], "read"));
  for (const reader of ["read", "bash", "indirect"]) {
    assert.equal(formatSkillsForPrompt(skills, reader), sdkFormatSkillsForPrompt(skills, reader));
  }
});
