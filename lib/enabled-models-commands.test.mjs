import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { parseEnabledModelsRequest, applyEnabledModelsCommand } =
  await createJiti(import.meta.url).import("./enabled-models-commands.ts");

test("app command parser preserves exact references, aliases and nested model IDs", () => {
  const input = { cwd: "fixture/project", op: "resync", renames: [{ from: "old", to: "new" }], modelRenames: [{ from: "old/a/x", to: "old/a/y" }], fullyEnabled: ["old"] };
  assert.deepEqual(parseEnabledModelsRequest(input), { ok: true, cwd: input.cwd, command: { op: input.op, renames: input.renames, modelRenames: input.modelRenames, fullyEnabled: input.fullyEnabled } });
  assert.deepEqual(parseEnabledModelsRequest({ op: "resync", renames: [] }), { ok: true, command: { op: "resync", renames: [], modelRenames: [], fullyEnabled: [] } });
  for (const body of [undefined, null, [], {}, { op: "models", enabled: "false", refs: [] }, { op: "models", enabled: true, refs: [null] }, { op: "provider", enabled: true, provider: "" }, { op: "resync", renames: [{ from: "a", to: "" }] }]) {
    assert.equal(parseEnabledModelsRequest(body).ok, false);
  }
});

test("application command uses a provider's explicit snapshot, never infers by the bare model ID", async () => {
  const input = { patterns: undefined, availableRefs: ["a/same", "b/same"], resolutions: [] };
  const edit = await applyEnabledModelsCommand({ op: "provider", provider: "a", enabled: false }, input, {
    resolve: async () => assert.fail("a simple toggle does not re-resolve"),
    refsForProvider: (provider) => { assert.equal(provider, "a"); return ["a/same"]; },
  });
  assert.deepEqual(edit, { ok: true, changed: true, patterns: ["b/same"] });
});
