// Pi compatibility adapter for the model test port. Only this module owns the
// SDK runtime/model, credentials, temp configuration and raw request evidence.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createAppModelRuntime } from "./app-model-runtime";
import {
  disallowsStoredDiscoveryAuth,
  isSameDiscoveryBaseUrl,
  readStoredProvider,
  requestedDiscoveryBaseUrls,
  resolveSavedDiscoveryBaseUrl,
  validateDiscoveryBaseUrl,
} from "./model-discovery-target";
import { payloadCarriesEffort, probeFailureStatus, probeModelFor } from "./thinking-level-probe";
import { runModelProbe } from "./model-probe";
import type { ModelProbeReply, ModelProbeRequest, ModelProbeSession } from "./model-probe-contract";

type Runtime = Awaited<ReturnType<typeof createAppModelRuntime>>;
type Model = NonNullable<ReturnType<Runtime["getModel"]>>;
const TEST_TIMEOUT_MS = 20_000;

/** Only status/category, not arbitrary upstream messages or credentials. */
function safeFailure(status: number | undefined, timedOut: boolean): string {
  if (timedOut) return "Test timed out";
  if (status === 401 || status === 403) return `HTTP ${status}: model authentication failed`;
  if (status === 429) return "HTTP 429: model rate limited";
  if (status !== undefined && status >= 400 && status <= 599) return `HTTP ${status}: model request failed`;
  return "Model returned an error";
}

function probeSession(runtime: Runtime, sourceModel: Model): ModelProbeSession {
  return {
    reasoningSupported: sourceModel.reasoning === true,
    async send({ reasoning, expectedEffort, omitOff } = {}) {
      const model = omitOff
        ? { ...sourceModel, thinkingLevelMap: { ...(sourceModel.thinkingLevelMap ?? {}), off: null } }
        : reasoning && expectedEffort !== undefined
          ? probeModelFor(sourceModel, reasoning, expectedEffort)
          : sourceModel;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
      let status: number | undefined;
      let effortObserved = false;
      const startedAt = Date.now();
      try {
        const message = await runtime.completeSimple(model, {
          messages: [{ role: "user", content: "Reply with OK only.", timestamp: Date.now() }],
        }, {
          sessionId: randomUUID(),
          maxTokens: 16,
          timeoutMs: TEST_TIMEOUT_MS,
          maxRetries: 0,
          cacheRetention: "none",
          signal: controller.signal,
          ...(reasoning ? { reasoning } : {}),
          ...(expectedEffort !== undefined ? {
            onPayload: (payload: unknown) => {
              // An exact value elsewhere (model id, role, message) is not
              // proof of a reasoning effort. The predicate does not retain
              // or expose any part of the actual provider payload.
              effortObserved ||= payloadCarriesEffort(payload, expectedEffort);
              return undefined;
            },
          } : {}),
          onResponse: (response) => { status = response.status; },
        });
        const failed = message.stopReason === "error" || message.stopReason === "aborted";
        const timedOut = controller.signal.aborted;
        if (failed) status = probeFailureStatus(status, message.errorMessage);
        const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
        return {
          failed, timedOut, effortObserved, status,
          latencyMs: Date.now() - startedAt,
          // This probe asks only for OK. Arbitrary upstream text can echo
          // secrets (including credentials the server resolved itself).
          // Keep real OK evidence; for other successful content report the
          // connection without claiming it returned OK or echoing it.
          responseText: text === "OK" ? text : "",
          ...(failed ? { error: safeFailure(status, timedOut) } : {}),
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

const refusal = (status: ModelProbeReply["status"], error: string): ModelProbeReply => ({
  status, result: { ok: false, error },
});

export async function runConfiguredModelProbe(request: ModelProbeRequest, fromThisMachine: boolean): Promise<ModelProbeReply> {
  let tempDir: string | undefined;
  try {
    const { providerName, provider, model, modelId, probeThinking } = request;
    const storedProvider = readStoredProvider(providerName);
    // Reuse the existing origin/credential boundary and URL normalizer.
    // A request-chosen endpoint never receives server-stored credentials.
    const requestedUrls = requestedDiscoveryBaseUrls(provider, model);
    const savedBaseUrl = await resolveSavedDiscoveryBaseUrl(providerName, storedProvider);
    const useStoredAuth = !disallowsStoredDiscoveryAuth(requestedUrls, savedBaseUrl);
    for (const url of requestedUrls) {
      const allowPrivate = fromThisMachine || isSameDiscoveryBaseUrl(url, savedBaseUrl);
      const invalid = validateDiscoveryBaseUrl(url, { allowPrivate });
      if (invalid) return refusal(400, invalid);
    }
    tempDir = mkdtempSync(join(tmpdir(), "pi-web-model-test-"));
    const modelsPath = join(tempDir, "models.json");
    const providerForRuntime = useStoredAuth ? { ...storedProvider, ...provider } : { ...provider };
    writeFileSync(modelsPath, JSON.stringify({
      providers: { [providerName]: { ...providerForRuntime, models: [{ ...model, id: modelId }] } },
    }, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    // For a new endpoint the runtime gets its own empty credential store.
    const runtime = await createAppModelRuntime(useStoredAuth
      ? { modelsPath }
      : { modelsPath, authPath: join(tempDir, "empty-auth.json") });
    if (runtime.getError()) return refusal(200, "Model configuration could not be loaded");
    const resolvedModel = runtime.getModel(providerName, modelId);
    if (!resolvedModel) return refusal(200, `Model not found: ${providerName}/${modelId}`);

    // Verify the effective composed model URL too, before any auth resolution
    // or probe, not merely the requested draft strings. A changed effective
    // URL must never silently inherit the saved endpoint's credentials.
    const effective = resolvedModel.baseUrl?.trim();
    if (effective) {
      if (useStoredAuth && !isSameDiscoveryBaseUrl(effective, savedBaseUrl)) {
        return refusal(400, "The effective model Base URL does not match the saved endpoint");
      }
      const invalid = validateDiscoveryBaseUrl(effective, {
        allowPrivate: fromThisMachine || isSameDiscoveryBaseUrl(effective, savedBaseUrl),
      });
      if (invalid) return refusal(400, invalid);
    }
    // Status only; completeSimple resolves auth once (including !command).
    const auth = runtime.getProviderAuthStatus(providerName);
    // An empty auth.json does not disable the SDK's built-in environment
    // fallback. A new endpoint may use its explicit literal models.json key,
    // or a local operator's explicit command/environment reference, but never
    // an implicit server credential just because the provider ID is familiar.
    // Remote drafts cannot use server-side secret references at a new origin.
    const explicitKey = typeof provider.apiKey === "string" && provider.apiKey.trim() !== "";
    const newEndpointAuthAllowed = auth.source === "models_json_key"
      || (fromThisMachine && explicitKey && (auth.source === "models_json_command" || auth.source === "environment"));
    if (!auth.configured || (!useStoredAuth && !newEndpointAuthAllowed)) {
      return refusal(200, `No API key found for "${providerName}"`);
    }
    return { status: 200, result: await runModelProbe(probeSession(runtime, resolvedModel), probeThinking, model.thinkingLevelMap) };
  } catch {
    return refusal(500, "Unable to complete the model probe. Check your configuration and try again.");
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}
