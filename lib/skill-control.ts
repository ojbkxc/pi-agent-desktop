import type { SkillsResponse, SkillToggleResult } from "./api-types";

export type SkillControlFailure = { ok: false; status: number; error: string };
export type SkillControlResult<T> = { ok: true; value: T } | SkillControlFailure;
export interface SkillToggleTarget {
  filePath: string;
  toggleKey: string;
}
export interface SkillToggleCommand {
  cwd: string;
  disableModelInvocation: boolean;
  batch: boolean;
  targets: SkillToggleTarget[];
}
export type SkillToggleResponse = { success: true } | { results: SkillToggleResult[] };

/** The transport handles HTTP; the app command port owns real catalogue
 * identity, edit eligibility, and the result of the filesystem mutation.
 * No SDK resource loader or arbitrary filesystem path is a transport API.
 */
export interface SkillControlPort {
  read(cwd: string): Promise<SkillControlResult<SkillsResponse>>;
  toggle(command: SkillToggleCommand): Promise<SkillControlResult<SkillToggleResponse>>;
}

export function skillControlFailure(status: number, error: string): SkillControlFailure {
  return { ok: false, status, error };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function key(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Both single and bulk edits use the same validation before any file action. */
export function parseSkillToggleCommand(value: unknown): SkillControlResult<SkillToggleCommand> {
  if (!record(value)) return skillControlFailure(400, "Expected a JSON object");
  const { cwd, filePath, filePaths, toggleKey, toggleKeys, disableModelInvocation } = value;
  if (!nonempty(cwd)) return skillControlFailure(400, "cwd required");
  if (typeof disableModelInvocation !== "boolean") return skillControlFailure(400, "disableModelInvocation must be a boolean");
  if (filePaths !== undefined) {
    if (filePath !== undefined || toggleKey !== undefined || !Array.isArray(filePaths)
      || filePaths.length === 0 || !filePaths.every(nonempty)) {
      return skillControlFailure(400, "filePaths must be a list of paths");
    }
    const unique = [...new Set(filePaths)];
    if (!record(toggleKeys) || Object.keys(toggleKeys).length !== unique.length) {
      return skillControlFailure(400, "Current skill toggle keys required");
    }
    const targets: SkillToggleTarget[] = [];
    for (const path of unique) {
      if (!Object.hasOwn(toggleKeys, path) || !key(toggleKeys[path])) return skillControlFailure(400, "Current skill toggle keys required");
      targets.push({ filePath: path, toggleKey: toggleKeys[path] as string });
    }
    return { ok: true, value: { cwd, disableModelInvocation, batch: true, targets } };
  }
  if (!nonempty(filePath)) return skillControlFailure(400, "filePath required");
  if (toggleKeys !== undefined || !key(toggleKey)) return skillControlFailure(400, "Current skill toggle key required");
  return { ok: true, value: { cwd, disableModelInvocation, batch: false, targets: [{ filePath, toggleKey }] } };
}
