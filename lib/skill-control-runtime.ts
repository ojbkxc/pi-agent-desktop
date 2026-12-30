// Existing Pi skill discovery is the compatibility adapter; toggling is a
// scoped app command, never a general-purpose Markdown write endpoint.
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import { defaultAgentDir } from "./agent-dir";
import type { SkillInfo, SkillsResponse, SkillToggleResult } from "./api-types";
import { replaceFileAtomicSync } from "./atomic-file";
import { builtinSkillsDir } from "./builtin-skills";
import { ccHahaSkillsDir, hasCcHahaSkills } from "./cc-haha-skills";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "./file-access";
import { hasParentDirectorySegment, hasWindowsStreamSegment } from "./path-security";
import { samePath } from "./paths";
import { getProjectTrustStatus } from "./project-trust";
import { readRegularFileText } from "./regular-file";
import { setDisableModelInvocation } from "./skill-frontmatter";
import { loadSkillsWithInstallInfo } from "./skills-service";
import { userHome } from "./user-home";
import { skillControlFailure, type SkillControlFailure, type SkillControlPort, type SkillToggleTarget } from "./skill-control";

const MAX_SKILL_BYTES = 1024 * 1024;
const SKILL_TOGGLE_SECRET = Symbol.for("pi-web:skill-toggle-v1-secret");
type Scope = { cwd: string; realCwd: string; roots: Set<string>; editRoots: Set<string>; agentDir: string };
type Catalogue = { scope: Scope; data: SkillsResponse };

function safeAbsolute(path: string): boolean {
  return isAbsolute(path) && !path.includes("\0") && !hasParentDirectorySegment(path) && !hasWindowsStreamSegment(path);
}
function currentScope(scope: Scope): boolean {
  try {
    return isExistingFilePathAllowed(scope.cwd, scope.roots)
      && samePath(realpathSync(scope.cwd), scope.realCwd)
      && statSync(scope.realCwd).isDirectory();
  } catch { return false; }
}

async function catalogue(cwd: string): Promise<Catalogue | SkillControlFailure> {
  if (!safeAbsolute(cwd)) return skillControlFailure(400, "cwd must be an absolute path");
  const roots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, roots)) return skillControlFailure(403, "Access denied");
  const realCwd = realpathSync(cwd);
  if (!statSync(realCwd).isDirectory()) return skillControlFailure(400, "cwd must be a directory");
  const agentDir = defaultAgentDir();
  const editRoots = new Set(roots);
  editRoots.add(agentDir);
  const globalSkills = join(userHome(), ".agents", "skills");
  if (existsSync(globalSkills)) editRoots.add(globalSkills);
  if (hasCcHahaSkills()) editRoots.add(ccHahaSkillsDir());
  const scope = { cwd, realCwd, roots, editRoots, agentDir };
  const data = await loadSkillsWithInstallInfo(cwd);
  if (!currentScope(scope)) return skillControlFailure(409, "Skill workspace changed; refresh the list");
  return { scope, data };
}

type EditableTarget = { realPath: string; toggleKey: string };

function targetKey(scope: Scope, skill: SkillInfo, realPath: string): string {
  // A dedicated per-process HMAC, not a path disclosure or a capability
  // usable without the ordinary authenticated scope/catalogue checks.
  const store = globalThis as Record<symbol, Buffer | undefined>;
  const secret = (store[SKILL_TOGGLE_SECRET] ??= randomBytes(32));
  return createHmac("sha256", secret).update(JSON.stringify([
    "skill-toggle-v1", scope.realCwd, skill.filePath, realPath, skill.name,
    skill.sourceInfo?.scope ?? null, skill.sourceInfo?.source ?? null,
  ])).digest("base64url");
}

function editableTarget(scope: Scope, skill: SkillInfo): EditableTarget | SkillControlFailure {
  try {
    const path = skill.filePath;
    if (!safeAbsolute(path) || extname(path).toLowerCase() !== ".md") return skillControlFailure(400, "Not a skill file");
    if (!isExistingFilePathAllowed(path, scope.editRoots)) return skillControlFailure(403, "Access denied");
    const realPath = realpathSync(path);
    const builtin = builtinSkillsDir();
    if (skill.builtin || (builtin && isExistingFilePathAllowed(realPath, new Set([builtin])))) {
      return skillControlFailure(403, "Built-in skills are read-only");
    }
    const stats = statSync(realPath);
    if (extname(realPath).toLowerCase() !== ".md" || !stats.isFile()) return skillControlFailure(400, "Not a skill file");
    if (stats.size > MAX_SKILL_BYTES) return skillControlFailure(413, "Skill file is larger than 1 MiB");
    const sourceScope = skill.sourceInfo?.scope;
    if (!["user", "project", "temporary"].includes(sourceScope ?? "")) return skillControlFailure(403, "Skill source cannot be edited");
    // The SDK loader already filters untrusted project resources. Check
    // current trust once more for a project-origin or unscoped workspace
    // path, so a decision revoked during async loading cannot be reused.
    if (sourceScope === "project" || (sourceScope === "temporary"
      && isFilePathAllowed(realPath, new Set([scope.realCwd])))) {
      const trust = getProjectTrustStatus(scope.cwd, scope.agentDir);
      if (!trust.trusted || trust.decisionError) return skillControlFailure(403, "Project resources must be trusted before editing skills");
    }
    return { realPath, toggleKey: targetKey(scope, skill, realPath) };
  } catch {
    return skillControlFailure(409, "Skill destination could not be verified; refresh the list");
  }
}

function fingerprint(path: string): string {
  const state = statSync(path, { bigint: true });
  if (!state.isFile()) throw new Error("not a file");
  return [state.dev, state.ino, state.size, state.mtimeNs, state.ctimeNs].join(":");
}

function editListedSkill(scope: Scope, data: SkillsResponse, target: SkillToggleTarget, disable: boolean): SkillControlFailure | null {
  const { filePath, toggleKey } = target;
  if (!safeAbsolute(filePath) || extname(filePath).toLowerCase() !== ".md") return skillControlFailure(400, "Not a skill file");
  if (!existsSync(filePath)) {
    return isFilePathAllowed(filePath, scope.editRoots) ? skillControlFailure(404, "file not found") : skillControlFailure(403, "Access denied");
  }
  if (!isExistingFilePathAllowed(filePath, scope.editRoots)) return skillControlFailure(403, "Access denied");
  const skill = data.skills.find((entry) => entry.filePath === filePath);
  if (!skill) return skillControlFailure(404, "Skill not found in this workspace");
  const observed = editableTarget(scope, skill);
  if ("ok" in observed) return observed;
  if (observed.toggleKey !== toggleKey) return skillControlFailure(409, "Skill destination changed; refresh the list");
  try {
    const before = fingerprint(observed.realPath);
    const content = readRegularFileText(observed.realPath, MAX_SKILL_BYTES);
    if (content === undefined) return skillControlFailure(404, "file not found");
    const updated = setDisableModelInvocation(content, disable);
    // No await between the last scope/target/identity checks and atomic
    // replacement. This is not descriptor-relative hostile-process locking.
    const current = editableTarget(scope, skill);
    if ("ok" in current) return current;
    if (!currentScope(scope) || current.toggleKey !== observed.toggleKey || fingerprint(observed.realPath) !== before) {
      return skillControlFailure(409, "Skill destination changed; refresh the list");
    }
    if (updated !== content) replaceFileAtomicSync(observed.realPath, updated);
    return null;
  } catch (error) {
    if (error instanceof Error && error.message === "Cannot edit disable-model-invocation: unsupported frontmatter formatting") {
      return skillControlFailure(409, error.message);
    }
    return skillControlFailure(500, "Skill file could not be safely edited");
  }
}

export const skillControl: SkillControlPort = {
  async read(cwd) {
    try {
      const loaded = await catalogue(cwd);
      if ("ok" in loaded) return loaded;
      return { ok: true, value: {
        ...loaded.data,
        skills: loaded.data.skills.map((skill) => {
          const view = { ...skill };
          // Only this adapter can issue an edit key, never a resource's fields.
          delete view.toggleKey;
          const target = editableTarget(loaded.scope, skill);
          return "ok" in target ? view : { ...view, toggleKey: target.toggleKey };
        }),
      } };
    } catch {
      return skillControlFailure(500, "Skill catalogue could not be read");
    }
  },
  async toggle(command) {
    try {
      const loaded = await catalogue(command.cwd);
      if ("ok" in loaded) return loaded;
      if (!command.batch) {
        const failed = editListedSkill(loaded.scope, loaded.data, command.targets[0], command.disableModelInvocation);
        return failed ?? { ok: true, value: { success: true } };
      }
      const results: SkillToggleResult[] = command.targets.map((target) => {
        const failed = editListedSkill(loaded.scope, loaded.data, target, command.disableModelInvocation);
        return { filePath: target.filePath, ...(failed ? { error: failed.error } : {}) };
      });
      return { ok: true, value: { results } };
    } catch {
      return skillControlFailure(500, "Skill catalogue could not be read");
    }
  },
};
