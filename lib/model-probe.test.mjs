import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { runModelProbe } = await jiti.import("./model-probe.ts");
const { parseModelProbeRequest } = await jiti.import("./model-probe-contract.ts");
const evidence = (value = {}) => ({
  failed: false, timedOut: false, effortObserved: true,
  status: 200, latencyMs: 1, responseText: "OK", ...value,
});

test("app request preserves opaque provider/model settings and validates endpoint/probe intent", () => {
  const provider = { api: "openai-completions", future: { flag: true } };
  const model = { id: "alias/model", custom: { vendor: "fixture" } };
  assert.deepEqual(parseModelProbeRequest({ providerName: " fixture ", provider, model, probeThinking: true }), {
    ok: true, request: { providerName: "fixture", provider, model, modelId: "alias/model", probeThinking: true },
  });
  for (const input of [null, [], {}, { providerName: "fixture", provider: {}, model: [] }, { providerName: "fixture", provider: { baseUrl: null }, model }, { providerName: "fixture", provider, model, probeThinking: 1 }]) {
    assert.equal(parseModelProbeRequest(input).ok, false);
  }
});

test("reasoning orchestration uses only transport evidence, skips disabled levels and caps parallel work", async () => {
  let active = 0, peak = 0;
  const requests = [];
  const session = {
    reasoningSupported: true,
    async send(options) {
      requests.push(options);
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (options.expectedEffort === "none") return evidence({ failed: true, status: 400 });
        if (options.reasoning === "high") return evidence({ effortObserved: false });
        return evidence();
      } finally { active--; }
    },
  };
  const reply = await runModelProbe(session, true, { minimal: null });
  assert.equal(reply.ok, true);
  assert.equal(peak, 2);
  assert.deepEqual(requests.slice(0, 2), [{ expectedEffort: "none" }, { omitOff: true }]);
  assert.equal(requests.some((entry) => entry.reasoning === "minimal"), false);
  assert.equal(reply.thinking.results.find((row) => row.level === "off").outcome, "rejected");
  assert.equal(reply.thinking.results.find((row) => row.level === "high").outcome, "not-sent");
});

test("unsupported or failed baseline cannot produce fabricated reasoning evidence", async () => {
  const unsupported = await runModelProbe({ reasoningSupported: false, send: () => assert.fail("no request") }, true, {});
  assert.equal(unsupported.ok, false);
  let sends = 0;
  const failed = await runModelProbe({
    reasoningSupported: true,
    send: async () => { sends++; return evidence({ failed: true, status: 401, error: "HTTP 401: model authentication failed" }); },
  }, true, {});
  assert.equal(failed.ok, false);
  assert.equal(failed.thinking, undefined);
  assert.equal(sends, 1);
});
