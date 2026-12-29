// Application-owned DTOs for the existing model test / reasoning probe API.
// Provider/model drafts remain opaque to retain all registered SDK options.
import type { ProbeLevel, ThinkingProbeSummary } from "./thinking-level-probe";

export interface ModelProbeRequest {
  providerName: string;
  provider: Record<string, unknown>;
  model: Record<string, unknown>;
  modelId: string;
  probeThinking: boolean;
}

export type ParsedModelProbeRequest =
  | { ok: true; request: ModelProbeRequest }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate endpoint-bearing fields and probe intent before opening any
 * credential-bearing runtime. Missing base URL means inherit; an explicit
 * malformed/blank value must not silently overwrite the saved endpoint.
 */
export function parseModelProbeRequest(value: unknown): ParsedModelProbeRequest {
  if (!isRecord(value)) return { ok: false, error: "Expected a JSON object" };
  const providerName = typeof value.providerName === "string" ? value.providerName.trim() : "";
  if (!providerName) return { ok: false, error: "providerName is required" };
  if (!isRecord(value.provider)) return { ok: false, error: "provider is required" };
  if (!isRecord(value.model)) return { ok: false, error: "model is required" };
  const modelId = typeof value.model.id === "string" ? value.model.id.trim() : "";
  if (!modelId) return { ok: false, error: "Model ID is required" };
  for (const baseUrl of [value.provider.baseUrl, value.model.baseUrl]) {
    if (baseUrl !== undefined && (typeof baseUrl !== "string" || !baseUrl.trim())) {
      return { ok: false, error: "Base URL is invalid" };
    }
  }
  if (value.probeThinking !== undefined && typeof value.probeThinking !== "boolean") {
    return { ok: false, error: "probeThinking must be a boolean" };
  }
  return {
    ok: true,
    request: { providerName, provider: value.provider, model: value.model, modelId, probeThinking: value.probeThinking === true },
  };
}

export interface ModelProbeOptions {
  reasoning?: ProbeLevel;
  /** The exact mapped effort that must be observed on the request wire. */
  expectedEffort?: string;
  /** Retry the connection without the refused off effort. */
  omitOff?: boolean;
}

export interface ModelProbeEvidence {
  failed: boolean;
  timedOut: boolean;
  /** True only when the expected value was observed in an effort field. */
  effortObserved: boolean;
  status?: number;
  latencyMs: number;
  /** Only a safe, verified response preview; never an arbitrary upstream body. */
  responseText: string;
  error?: string;
}

/** The orchestrator can request model-test evidence, but cannot access the
 * model runtime, credentials, raw provider request or provider response.
 */
export interface ModelProbeSession {
  reasoningSupported: boolean;
  send(options?: ModelProbeOptions): Promise<ModelProbeEvidence>;
}

export type ModelProbeResult =
  | { ok: false; error: string; latencyMs?: number; status?: number }
  | { ok: true; latencyMs: number; status?: number; responseText: string; thinking?: ThinkingProbeSummary };
export interface ModelProbeReply {
  status: 200 | 400 | 500;
  result: ModelProbeResult;
}
