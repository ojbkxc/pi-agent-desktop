/** Explicit offline synthetic admission input, never a migration or write API.
 * The native reader cannot authenticate this input's staging provenance. */
import { planSyntheticBaselineRehearsal } from "./baseline-rehearsal";

export function describeSyntheticBaselineAdmission(report: unknown, request: unknown) {
  const draft = planSyntheticBaselineRehearsal(report, request);
  if (draft.status === "blocked") return draft;
  return {
    schemaVersion: 2 as const,
    kind: "synthetic-baseline-admission" as const,
    fixtureId: draft.fixtureId,
    source: draft.source,
    target: draft.target,
    rosterMetadata: draft.rosterMetadata,
    taskMetadata: draft.taskMetadata,
    registrationDrafts: draft.registrationDrafts,
    importAuthorized: false as const,
    executionAuthorized: false as const,
  };
}
