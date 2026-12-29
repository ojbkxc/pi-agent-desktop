// App-owned reasoning probe orchestration. This never sees SDK model objects,
// credentials, upstream bodies, or raw provider payloads.
import {
  PROBE_LEVELS, classifyProbeFailure, mapWithConcurrency, offProbeValue,
  probeValueFor, summarizeThinkingProbe, type LevelProbeResult, type ThinkingLevelMap,
} from "./thinking-level-probe";
import type { ModelProbeResult, ModelProbeSession } from "./model-probe-contract";

/** Level probes run a few at a time: six at once trips some providers' rate limits. */
const PROBE_CONCURRENCY = 2;

function draftThinkingLevelMap(value: unknown): ThinkingLevelMap | undefined {
  if (typeof value !== "object" || !value || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([, entry]) => entry === null || typeof entry === "string");
  return Object.fromEntries(entries);
}

async function probeLevels(session: ModelProbeSession, map: ThinkingLevelMap | undefined): Promise<LevelProbeResult[]> {
  return mapWithConcurrency(PROBE_LEVELS, PROBE_CONCURRENCY, async (level): Promise<LevelProbeResult> => {
    const value = probeValueFor(level, map);
    if (value === null) return { level, value, outcome: "skipped" };
    try {
      const evidence = await session.send({ reasoning: level, expectedEffort: value });
      if (!evidence.effortObserved) return { level, value, outcome: "not-sent", status: evidence.status };
      if (!evidence.failed) return { level, value, outcome: "accepted", status: evidence.status };
      return {
        level, value,
        outcome: evidence.timedOut ? "inconclusive" : classifyProbeFailure(evidence.status),
        status: evidence.status,
        error: evidence.error ?? "Model returned an error",
      };
    } catch {
      return { level, value, outcome: "inconclusive", error: "Model probe did not return a confirmed response" };
    }
  });
}

export async function runModelProbe(
  session: ModelProbeSession,
  probeThinking: boolean,
  requestedMap: unknown,
): Promise<ModelProbeResult> {
  if (probeThinking && !session.reasoningSupported) {
    return { ok: false, error: "This model is not marked as a reasoning model" };
  }

  // The plain request is the connection test, plus the off-level evidence.
  // A refused off effort is conclusive only if the no-effort baseline works.
  const draftMap = draftThinkingLevelMap(requestedMap);
  const offValue = probeThinking ? offProbeValue(draftMap) : null;
  let baseline = await session.send(offValue === null ? {} : { expectedEffort: offValue });
  let offResult: LevelProbeResult | undefined;
  if (probeThinking) {
    if (offValue === null) {
      offResult = { level: "off", value: null, outcome: "skipped" };
    } else if (!baseline.effortObserved) {
      offResult = { level: "off", value: offValue, outcome: "not-sent", status: baseline.status };
    } else if (!baseline.failed) {
      offResult = { level: "off", value: offValue, outcome: "accepted", status: baseline.status };
    } else {
      offResult = {
        level: "off", value: offValue,
        outcome: baseline.timedOut ? "inconclusive" : classifyProbeFailure(baseline.status),
        status: baseline.status, error: baseline.error ?? "Model returned an error",
      };
      if (offResult.outcome === "rejected") {
        const withoutOff = await session.send({ omitOff: true });
        if (withoutOff.failed) offResult = { ...offResult, outcome: "inconclusive" };
        else baseline = withoutOff;
      }
    }
  }
  if (baseline.failed) {
    return {
      ok: false, error: baseline.error ?? "Model returned an error",
      latencyMs: baseline.latencyMs, status: baseline.status,
    };
  }

  return {
    ok: true, latencyMs: baseline.latencyMs, status: baseline.status,
    responseText: baseline.responseText,
    ...(probeThinking ? {
      thinking: summarizeThinkingProbe(draftMap, [...(offResult ? [offResult] : []), ...await probeLevels(session, draftMap)]),
    } : {}),
  };
}
