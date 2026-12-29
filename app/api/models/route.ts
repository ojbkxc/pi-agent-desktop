import { existsSync } from "fs";
import { stat } from "fs/promises";
import { resolve } from "path";
import {
  loadModelsWithCache,
  withSafeModelLoadFailure,
  type ModelsData,
} from "@/lib/models-cache";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { chatWorkspaceDir, isChatFolderPath } from "@/lib/chat-workspace";
import { inferRemovedWorktree } from "@/lib/worktree";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { openProjectModelPreferences } from "@/lib/project-model-preferences-runtime";

export const dynamic = "force-dynamic";

const EMPTY_MODELS: ModelsData = {
  models: {},
  modelList: [],
  defaultModel: null,
  defaultThinkingLevel: null,
  savedDefaultThinkingLevel: null,
  thinkingLevels: {},
  thinkingLevelMaps: {},
  thinkingLevelPins: {},
};

export async function GET(req: Request) {
  // 不带 ?cwd 时退回进程 cwd（网页版=仓库根，可过白名单，行为不变）。打包版下进程 cwd 是
  // 安装包内部（`resources/server`），永远不在白名单里——所以下面把「没给 cwd」和「给了但
  // 不允许」分开报：前者 400（调用方必须说明项目目录），后者 403。
  const rawCwd = new URL(req.url).searchParams.get("cwd");
  const requestedCwd = resolve(rawCwd || process.cwd());
  // A subagent run isolated in a worktree has that worktree removed when the run
  // finishes, yet its session file still records the worktree as its cwd. Fall back
  // to the main repo it branched from, so opening a finished subagent resolves the
  // same models a non-isolated one would. The roots check below runs on the folder
  // actually answered from, so the fallback reaches no project that was not allowed
  // by name already.
  const cwd = existsSync(requestedCwd)
    ? requestedCwd
    : inferRemovedWorktree(requestedCwd)?.projectRoot ?? requestedCwd;

  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    // Typed: a moved project's session is not a model problem (#1422).
    return Response.json(cwdMissingBody(cwd), { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 });
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return Response.json(
      rawCwd
        ? { error: "Access denied" }
        : { error: "Access denied: no ?cwd given, and this process's working directory is not an allowed project folder" },
      { status: rawCwd ? 403 : 400 },
    );
  }

  try {
    // Every chat folder gets the same list (same chat policy, no project config), so they
    // share the chat root's entry instead of a cold load for each chat opened.
    const cacheKey = isChatFolderPath(cwd) ? chatWorkspaceDir() : cwd;
    return Response.json(await loadModelsWithCache(cacheKey, async () => (await openProjectModelPreferences(cwd)).readCatalog()));
  } catch {
    return Response.json(withSafeModelLoadFailure(EMPTY_MODELS));
  }
}
