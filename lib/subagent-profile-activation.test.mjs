import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { editProfileActivation } = await createJiti(import.meta.url).import("./subagent-profile-activation.ts");

test("activation preserves comments, quoted root keys, nested keys and body bytes", () => {
  for (const nl of ["\n", "\r\n", "\r"]) {
    const original = ["---", "options:", "  enabled: true", '"enabled": true # approval', "other: yes", "---", "enabled: true", "", ""].join(nl);
    const next = editProfileActivation(original, false);
    assert.equal(next, original.replace('"enabled": true # approval', '"enabled": false # approval'));
    assert.equal(editProfileActivation(next, false), next);
    assert.equal(editProfileActivation(next, true), original);
  }
});

test("activation refuses unsafe YAML rather than normalizing other runtime choices", () => {
  for (const original of [
    "---\nenabled: true\nenabled: false\n---\nBODY",
    "---\n{enabled: true, tools: read}\n---\nBODY",
    "---\nenabled: |\n  true\n---\nBODY",
    "---\nflags: &flags {enabled: true}\n<<: *flags\n---\nBODY",
    "---\nname: fixture\n",
  ]) assert.throws(() => editProfileActivation(original, false));
});
