const id = /^[1-9]\d{0,19}$/;
export function candidateRun(env = process.env) {
  if (env.GITHUB_ACTIONS !== "true") return null;
  const runId = env.GITHUB_RUN_ID, attempt = env.GITHUB_RUN_ATTEMPT;
  if (!id.test(runId) || !id.test(attempt)) throw new Error("invalid CI run identity");
  return { runId, attempt };
}
export function sameCandidateRun(actual, expected) {
  return !!actual && !!expected && actual.runId === expected.runId && id.test(actual.runId) && id.test(actual.attempt) && id.test(expected.attempt)
    && BigInt(actual.attempt) <= BigInt(expected.attempt);
}
