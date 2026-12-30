import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { readFileSync } from "node:fs";

const cfg = JSON.parse(readFileSync(new URL("../src-tauri/tauri.independent.dev.conf.json", import.meta.url), "utf8"));
const keys = ["PI_AGENT_INDEPENDENT_DEV", "NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV", "PI_WEB_APP_NAME"];
function preserveEnvironment(t) {
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}
const load = () => createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });

test("independent product and PWA identity come from dev config, compatible manifest is unchanged", async (t) => {
  preserveEnvironment(t);
  process.env.PI_WEB_APP_NAME = "Compatible custom name";
  delete process.env.PI_AGENT_INDEPENDENT_DEV;
  delete process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV;
  const jiti = load();
  const { GET } = await jiti.import("../app/manifest.webmanifest/route.ts");
  const stable = await GET().json();
  assert.equal(stable.name, "Compatible custom name");
  assert.equal(stable.id, "/");

  for (const [runtime, bundle] of [["1", "1"], ["1", "0"], ["0", "1"]]) {
    process.env.PI_AGENT_INDEPENDENT_DEV = runtime;
    process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV = bundle;
    const branding = await load().import("./branding.ts");
    assert.equal(branding.isIndependentDevelopment(), true, "either marker fails closed");
    assert.equal(branding.PRODUCT_NAME, "PIXH (Development)");
    assert.equal(branding.PRODUCT_NAME, cfg.productName);
    const manifest = await GET().json();
    assert.equal(manifest.name, cfg.productName);
    assert.equal(manifest.short_name, cfg.productName);
    assert.equal(manifest.id, `/${cfg.identifier}`);
  }
  const source = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  assert.match(source, /NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV: independentDev \? "1" : "0"/);
});

test("independent mode forbids stable GitHub checks, native updater invocation and repository prompts", async (t) => {
  preserveEnvironment(t);
  const jiti = load();
  const { APP_UPDATE_PROJECTS, getLatestAppRelease } = await jiti.import("./app-updates.ts");
  const { installLatestDesktopRelease } = await jiti.import("./desktop-updater.ts");
  const { shouldShowStarPrompt, STAR_PROMPT_MIN_AGE_MS } = await jiti.import("./star-prompt.ts");
  const complex = { aborted: false, toolCalls: 10 };
  delete process.env.PI_AGENT_INDEPENDENT_DEV;
  delete process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV;
  assert.equal(shouldShowStarPrompt({ firstSeenAt: 1 }, complex, STAR_PROMPT_MIN_AGE_MS + 2), true);
  for (const [runtime, bundle] of [["1", "0"], ["0", "1"], ["1", "1"]]) {
    process.env.PI_AGENT_INDEPENDENT_DEV = runtime;
    process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV = bundle;
    let requests = 0, progress = 0;
    await assert.rejects(getLatestAppRelease(APP_UPDATE_PROJECTS[0], {
      fetcher: async () => { requests++; throw new Error("unexpected stable feed"); },
    }), /no configured release feed/);
    await assert.rejects(installLatestDesktopRelease(() => { progress++; }), /cannot install compatible releases/);
    assert.equal(requests, 0);
    assert.equal(progress, 0);
    assert.equal(shouldShowStarPrompt({ firstSeenAt: 1 }, complex, STAR_PROMPT_MIN_AGE_MS + 2), false);
  }
});
