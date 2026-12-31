import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { parseDefaultPreferencesRequest, isThinkingLevel } =
  await createJiti(import.meta.url).import("./project-model-preferences.ts");

test("app request contract retains existing provider/model IDs and each thinking level without SDK", () => {
  for (const thinkingLevel of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(isThinkingLevel(thinkingLevel), true);
    assert.deepEqual(parseDefaultPreferencesRequest({
      cwd: "/fixture/home", provider: "gateway", modelId: "org/model:tag", thinkingLevel, futureField: "ignored",
    }), {
      ok: true, cwd: "/fixture/home", edit: { model: { provider: "gateway", modelId: "org/model:tag" }, thinkingLevel },
    });
  }
  assert.deepEqual(parseDefaultPreferencesRequest({ thinkingLevel: "off" }), { ok: true, edit: { thinkingLevel: "off" } });
  assert.deepEqual(parseDefaultPreferencesRequest({ provider: "custom", modelId: "one" }), { ok: true, edit: { model: { provider: "custom", modelId: "one" } } });
  for (const input of [undefined, null, [], 0, false, {}, { cwd: null, thinkingLevel: "high" }, { provider: "custom", modelId: "" }, { thinkingLevel: "auto" }]) {
    assert.equal(parseDefaultPreferencesRequest(input).ok, false);
  }
});

test("supportedThinkingLevels matches Pi SDK getSupportedThinkingLevels", async () => {
  const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
  const { supportedThinkingLevels } = await createJiti(import.meta.url).import("./project-model-preferences-runtime.ts");
  const models = [
    { reasoning: false },
    { reasoning: true },
    { reasoning: true, thinkingLevelMap: { minimal: null, low: "low", xhigh: "xhigh" } },
    { reasoning: true, thinkingLevelMap: { off: null, max: "max", xhigh: null } },
  ];
  for (const model of models) {
    assert.deepEqual(supportedThinkingLevels(model), getSupportedThinkingLevels(model));
  }
});
