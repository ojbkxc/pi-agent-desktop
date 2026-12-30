import {
  COMPACTION_LIMITS,
  defaultCompactionPolicy,
  type CompactionLimits,
  type CompactionMode,
  type CompactionModelCandidate,
  type CompactionPolicy,
} from "./compaction-settings-api";

// The settings UI consumes these scalar observations, never a live SDK
// runtime, SettingsManager, credential, model request or provider object.
/** A tier whose effective trigger differs from the requested tier has applied=false. */
export interface CompactionModeSummary {
  trigger: number;
  percent: number;
  applied: boolean;
}

export interface CompactionTriggerSummary {
  model: string;
  contextWindow: number;
  modes: Record<CompactionMode, CompactionModeSummary>;
}

export interface CompactionCatalogObservation {
  candidates: CompactionModelCandidate[];
  thresholds: CompactionTriggerSummary | null;
}

export interface CompactionSettingsPort {
  readPolicy(): CompactionPolicy;
  writePolicy(patch: Partial<CompactionPolicy>): CompactionPolicy;
  readGlobalCatalog(policy: CompactionPolicy): Promise<CompactionCatalogObservation>;
}

export interface CompactionSettingsView extends CompactionCatalogObservation {
  policy: CompactionPolicy;
  defaults: CompactionPolicy;
  limits: CompactionLimits;
  candidatesError?: string;
}

export async function readCompactionSettingsView(port: CompactionSettingsPort): Promise<CompactionSettingsView> {
  const policy = port.readPolicy();
  const base = { policy, defaults: defaultCompactionPolicy(), limits: COMPACTION_LIMITS };
  try {
    return { ...base, ...await port.readGlobalCatalog(policy) };
  } catch {
    // Fail only the catalog enrichment, leaving the user's policy editable.
    // SDK/provider errors can expose credential or local path information.
    return { ...base, candidates: [], thresholds: null, candidatesError: "Model list is temporarily unavailable." };
  }
}
