import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { readCompactionSettingsView } = await jiti.import("./compaction-settings-port.ts");
const { defaultCompactionPolicy } = await jiti.import("./compaction-settings-api.ts");

test("catalog failure remains isolated; GET does not write or reveal SDK errors", async () => {
  const policy = { ...defaultCompactionPolicy(), mode: "long", preferredModels: ["fixture/x"] };
  const view = await readCompactionSettingsView({
    readPolicy: () => policy,
    writePolicy: () => assert.fail("reading must not write"),
    readGlobalCatalog: async (actual) => {
      assert.deepEqual(actual, policy);
      throw new Error("synthetic secret/local provider path");
    },
  });
  assert.deepEqual(view.policy, policy);
  assert.deepEqual(view.candidates, []);
  assert.equal(view.thresholds, null);
  assert.equal(view.candidatesError, "Model list is temporarily unavailable.");
  assert.doesNotMatch(JSON.stringify(view), /synthetic secret/);
});
