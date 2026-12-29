// Application command and projection port for the existing enabledModels API.
import {
  clearEnabledModels, constrainProviderEntries, pruneStaleEnabledModels,
  renameModelPatterns, renameProviderPatterns, samePatterns, setModelsEnabled,
  type EnabledModelsEdit, type EnabledModelsInput, type EnabledModelsView,
  type ProviderRename,
} from "./enabled-models";

export type EnabledModelsCommand =
  | { op: "clear" | "prune" }
  | { op: "models"; refs: string[]; enabled: boolean }
  | { op: "provider"; provider: string; enabled: boolean }
  | { op: "resync"; renames: ProviderRename[]; modelRenames: ProviderRename[]; fullyEnabled: string[] };

export type EnabledModelsRequest =
  | { ok: true; cwd?: string; command: EnabledModelsCommand }
  | { ok: false; error: string };

export type EnabledModelsMutation =
  | { ok: true; view: EnabledModelsView }
  | { ok: false; reason: "project-scope" | "last-model" };

/** App-owned port, with no SDK model/runtime/credentials/settings objects. */
export interface EnabledModelsPreferences {
  read(cwd: string): Promise<EnabledModelsView>;
  mutate(cwd: string, command: EnabledModelsCommand): Promise<EnabledModelsMutation>;
}

function renamePairs(value: unknown): ProviderRename[] | null {
  if (!Array.isArray(value)) return null;
  const renames: ProviderRename[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || !entry || Array.isArray(entry)) return null;
    const { from, to } = entry as Record<string, unknown>;
    if (typeof from !== "string" || typeof to !== "string" || !from || !to) return null;
    renames.push({ from, to });
  }
  return renames;
}
function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? [...value] : null;
}

/** Validate the whole operation before opening providers or settings. */
export function parseEnabledModelsRequest(value: unknown): EnabledModelsRequest {
  if (typeof value !== "object" || !value || Array.isArray(value)) return { ok: false, error: "Expected a JSON object" };
  const body = value as Record<string, unknown>;
  const op = body.op;
  if (op !== "models" && op !== "provider" && op !== "clear" && op !== "prune" && op !== "resync") return { ok: false, error: "Invalid op" };
  if ((op === "models" || op === "provider") && typeof body.enabled !== "boolean") return { ok: false, error: "enabled must be a boolean" };
  if (body.cwd !== undefined && typeof body.cwd !== "string") return { ok: false, error: "Invalid cwd" };
  const cwd = typeof body.cwd === "string" ? { cwd: body.cwd } : {};
  let command: EnabledModelsCommand;
  if (op === "clear" || op === "prune") {
    command = { op };
  } else if (op === "resync") {
    const renames = renamePairs(body.renames);
    const modelRenames = renamePairs(body.modelRenames ?? []);
    const fullyEnabled = stringArray(body.fullyEnabled ?? []);
    if (!renames || !modelRenames || !fullyEnabled) return { ok: false, error: "Invalid resync payload" };
    command = { op, renames, modelRenames, fullyEnabled };
  } else if (op === "provider") {
    if (typeof body.provider !== "string" || !body.provider) return { ok: false, error: "provider is required" };
    command = { op, provider: body.provider, enabled: body.enabled === true };
  } else {
    const refs = stringArray(body.refs);
    if (!refs) return { ok: false, error: "refs must be an array of strings" };
    command = { op, refs, enabled: body.enabled === true };
  }
  return { ok: true, ...cwd, command };
}

/** Every resolution below is against the same available-model snapshot.
 * Matching/aliases/pins remain the existing SDK resolver's responsibility.
 */
export interface EnabledModelsResolution {
  resolve(patterns: string[] | undefined): Promise<EnabledModelsInput>;
  refsForProvider(provider: string): readonly string[];
}

export async function applyEnabledModelsCommand(
  command: EnabledModelsCommand,
  input: EnabledModelsInput,
  resolution: EnabledModelsResolution,
): Promise<EnabledModelsEdit> {
  switch (command.op) {
    case "clear": return clearEnabledModels(input);
    case "prune": return pruneStaleEnabledModels(input);
    case "models": return setModelsEnabled(input, command.refs, command.enabled);
    case "provider": return setModelsEnabled(input, resolution.refsForProvider(command.provider), command.enabled);
    case "resync": {
      const { renames, modelRenames, fullyEnabled } = command;
      const original = input.patterns;
      // Rename model references first, then provider ids. Resolve the new
      // catalog again, and constrain globs to the provider they name.
      const renamed = renameProviderPatterns(renameModelPatterns(original, modelRenames), renames);
      let current = renamed === original ? input : await resolution.resolve(renamed);
      const constrained = constrainProviderEntries(current);
      if (constrained.ok && constrained.changed) current = await resolution.resolve(constrained.patterns);
      const refs = fullyEnabled
        .map((id) => renames.find((rename) => rename.from === id)?.to ?? id)
        .flatMap((id) => resolution.refsForProvider(id));
      const edit = setModelsEnabled(current, refs, true);
      if (!edit.ok) return edit;
      return { ok: true, patterns: edit.patterns, changed: !samePatterns(edit.patterns, original) };
    }
  }
}
