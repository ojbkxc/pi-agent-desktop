import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = mkdtempSync(join(tmpdir(), "pi-web-skill-market-install-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
});

const { isSafeRelativePath, installMarketSkill } = await jiti.import("./install-service.ts");
const { clawhubProvider } = await jiti.import("./clawhub-provider.ts");
const { MARKET_LIMITS } = await jiti.import("./types.ts");
const { clearMarketCache } = await jiti.import("./market-service.ts");

after(() => {
  clearMarketCache();
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  rmSync(testAgentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("isSafeRelativePath rejects dot, empty segments, traversal, and absolute paths", () => {
  assert.equal(isSafeRelativePath("SKILL.md"), true);
  assert.equal(isSafeRelativePath("./SKILL.md"), true);
  assert.equal(isSafeRelativePath("scripts/helper.py"), true);

  for (const bad of [
    "",
    ".",
    "./",
    "a//b.md",
    "a/b/",
    "/etc/passwd",
    "../secret",
    "a/../../b",
    "a\\..\\b",
    "a\0b",
  ]) {
    assert.equal(isSafeRelativePath(bad), false, `expected rejected: ${JSON.stringify(bad)}`);
  }
});

test("installMarketSkill enforces downloaded UTF-8 byte limits even when metadata underreports", async () => {
  const originalDetail = clawhubProvider.detail;
  const originalFetchFile = clawhubProvider.fetchFile;
  clawhubProvider.detail = async () => ({
    source: "clawhub",
    slug: "oversize-skill",
    owner: "alice",
    version: "1.0.0",
    files: [{ path: "SKILL.md", size: 10, language: "markdown", tooBig: false }],
  });
  clawhubProvider.fetchFile = async () => ({
    path: "SKILL.md",
    content: "a".repeat(MARKET_LIMITS.maxFileSize + 1),
    language: "markdown",
  });
  try {
    clearMarketCache();
    await assert.rejects(
      installMarketSkill("clawhub", "oversize-skill", "alice"),
      /超过单文件上限/,
    );
  } finally {
    clawhubProvider.detail = originalDetail;
    clawhubProvider.fetchFile = originalFetchFile;
  }
});

test("installMarketSkill rejects concurrent installs from different owners for the same directory", async () => {
  const originalDetail = clawhubProvider.detail;
  const originalFetchFile = clawhubProvider.fetchFile;
  let releaseFirst;
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  clawhubProvider.detail = async (slug, owner) => ({
    source: "clawhub",
    slug,
    owner,
    version: "1.0.0",
    files: [{ path: "SKILL.md", size: 5, language: "markdown", tooBig: false }],
  });
  clawhubProvider.fetchFile = async () => {
    await gate;
    return { path: "SKILL.md", content: "hello", language: "markdown" };
  };
  try {
    clearMarketCache();
    const first = installMarketSkill("clawhub", "shared-slug", "owner-a");
    await assert.rejects(
      installMarketSkill("clawhub", "shared-slug", "owner-b"),
      /正在安装中/,
    );
    releaseFirst();
    const result = await first;
    assert.ok(result.installedPath.endsWith("clawhub-shared-slug"));
  } finally {
    clawhubProvider.detail = originalDetail;
    clawhubProvider.fetchFile = originalFetchFile;
  }
});
