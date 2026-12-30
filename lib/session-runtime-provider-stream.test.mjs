// Real Rust response normalizer → existing application streaming reducer.
// No mock SDK events, provider connection, tool execution or agent settlement.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { streamReducer, INITIAL_STREAMING_STATE } = await jiti.import("./streaming-message.ts");
const { parseAgentEventFrameV1 } = await jiti.import("./agent-event-contract.ts");
const target = process.env.CARGO_TARGET_DIR
  ? resolve(process.env.CARGO_TARGET_DIR)
  : fileURLToPath(new URL("../src-tauri/crates/session-runtime/target", import.meta.url));
const binary = join(target, "debug", process.platform === "win32" ? "session-runtime.exe" : "session-runtime");
const real = { skip: process.env.PI_RUST_PROVIDER_STREAM_TEST !== "1" && "explicit real synthetic provider parser binary required" };
function run(args) {
  const result = spawnSync(binary, args, { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "");
  return result;
}
function replay(deltas) {
  let state = INITIAL_STREAMING_STATE;
  for (const [index, delta] of deltas.entries()) {
    assert.ok(!["done", "error", "agent_end", "agent_settled", "prompt_done"].includes(delta.type));
    if (index === 0) {
      assert.deepEqual(delta, { type: "start" });
      state = streamReducer(state, { type: "start" });
      state = streamReducer(state, { type: "snapshot", message: { role: "assistant", content: [], provider: "fixture-provider", model: "fixture-model" } });
    } else {
      const event = parseAgentEventFrameV1(JSON.stringify({ type: "message_update", assistantMessageEvent: delta }));
      assert.equal(event.type, "message_update");
      state = streamReducer(state, { type: "delta", event: event.assistantMessageEvent });
    }
  }
  return state;
}
test("actual native synthetic SSE deltas render in existing message reducer without Pi or fake settlement", real, () => {
  const result = run(["--synthetic-provider-stream"]);
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.executionAuthorized, false);
  const { complete, truncated } = report;
  assert.deepEqual(complete.step.termination, { kind: "provider_finish", reason: "tool_use" });
  assert.deepEqual(complete.step.usage, { input: 9, output: 3, cacheRead: 2 });
  const state = replay(complete.events);
  assert.equal(state.isStreaming, true, "provider step is not entire agent completion");
  assert.deepEqual(state.streamingMessage.content, [
    { type: "thinking", thinking: "思考。" },
    { type: "text", text: "查看 🌍" },
    { type: "toolCall", toolCallId: "fixture-read", toolName: "read", input: { path: "fixture.txt" } },
  ]);
  assert.deepEqual(truncated.step.termination, { kind: "unknown", error: "truncated" });
  assert.ok(!truncated.events.some(event => event.type.endsWith("_end")));
  const partial = replay(truncated.events);
  assert.deepEqual(partial.streamingMessage.content[2], {
    type: "toolCall", toolCallId: "fixture-read", toolName: "read", input: {}, rawInput: '{"path":"fixture.txt"}',
  });
  assert.equal(truncated.step.content[2].type, "partialToolCall");
  assert.deepEqual(complete.step.content[2], {
    type: "toolCall", id: "fixture-read", name: "read", arguments: { path: "fixture.txt" },
  });
});
test("actual fixed synthetic CLI cannot accept provider or arbitrary paths", real, () => {
  const result = run(["--synthetic-provider-stream", "fixture-path"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
});
