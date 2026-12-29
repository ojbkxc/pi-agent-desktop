import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { parseNewSessionRequest, projectNewSessionStartState } =
  await createJiti(import.meta.url).import("./new-session-contract.ts");

test("application startup contract preserves exact explicit choices, tool override and extension payload", () => {
  assert.deepEqual(parseNewSessionRequest({
    cwd: "/fixture/project", provider: "alias-provider", modelId: "org/model:tag",
    thinkingLevel: "off", toolNames: [], type: "extension_ui_response", id: "request", confirmed: true,
  }), {
    ok: true, request: {
      cwd: "/fixture/project", initialModel: { provider: "alias-provider", modelId: "org/model:tag" },
      thinkingLevel: "off", requestedToolNames: [],
      command: { type: "extension_ui_response", id: "request", confirmed: true },
    },
  });
  assert.deepEqual(parseNewSessionRequest({ cwd: "/fixture", type: "ensure_session" }), {
    ok: true, request: { cwd: "/fixture", command: { type: "ensure_session" } },
  });
  const invalid = parseNewSessionRequest({ cwd: "/fixture", type: "prompt", provider: 123, modelId: "id", message: "hello" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.commandType, "prompt");
});

test("state projection keeps actual model identity and null/omitted thinking without SDK details", () => {
  const actual = { model: { provider: "synthetic", id: "org/model", apiKey: "fixture-secret", baseUrl: "https://fixture.invalid" }, thinkingLevel: null, systemPrompt: "not part of new state" };
  assert.deepEqual(projectNewSessionStartState(actual), { model: { provider: "synthetic", modelId: "org/model" }, thinkingLevel: null });
  assert.deepEqual(projectNewSessionStartState({ model: undefined }), { model: null });
  assert.deepEqual(projectNewSessionStartState({ model: { provider: "", id: "bad" }, thinkingLevel: "off" }), { model: null, thinkingLevel: "off" });
  assert.throws(() => projectNewSessionStartState(null), /state is unavailable/);
});
