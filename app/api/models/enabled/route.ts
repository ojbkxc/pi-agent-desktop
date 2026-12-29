import { stat } from "fs/promises";
import { resolve } from "path";
import { parseEnabledModelsRequest } from "@/lib/enabled-models-commands";
import { enabledModelsPreferences } from "@/lib/enabled-models-runtime";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * Resolve the cwd whose project settings decide whether the global value is
 * shadowed. It is only read, never written, but it still points at a settings
 * file, so it goes through the same allow-list as `/api/files`.
 */
async function resolveCwd(raw: string | null): Promise<{ cwd: string } | { error: Response }> {
  // 不带 ?cwd：退回进程 cwd —— 但**同样要过白名单**。以前这里直接返回、绕过了检查：
  // 打包版下进程 cwd 是安装包内部（`resources/server`），于是它会去读一份不存在的项目
  // 设置，静默给出**错误的**「全局值有没有被项目覆盖」的答案。宁可明确报错，也不要错答。
  if (!raw) {
    const fallback = process.cwd();
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(fallback, allowedRoots)) {
      return {
        error: Response.json(
          { error: "Access denied: no ?cwd given, and this process's working directory is not an allowed project folder" },
          { status: 400 },
        ),
      };
    }
    return { cwd: fallback };
  }
  const cwd = resolve(raw);
  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return { error: Response.json({ error: `Directory does not exist: ${cwd}` }, { status: 400 }) };
  }
  if (!cwdStat.isDirectory()) {
    return { error: Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 }) };
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { error: Response.json({ error: "Access denied" }, { status: 403 }) };
  }
  return { cwd };
}

export async function GET(req: Request) {
  const resolved = await resolveCwd(new URL(req.url).searchParams.get("cwd"));
  if ("error" in resolved) return resolved.error;

  try {
    return Response.json(await enabledModelsPreferences.read(resolved.cwd));
  } catch {
    return Response.json({ error: "Unable to read model selection. Check your configuration and try again." }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return Response.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const request = parseEnabledModelsRequest(body);
  if (!request.ok) return Response.json({ error: request.error }, { status: 400 });
  const resolved = await resolveCwd(request.cwd ?? null);
  if ("error" in resolved) return resolved.error;
  try {
    const result = await enabledModelsPreferences.mutate(resolved.cwd, request.command);
    if (!result.ok) {
      const error = result.reason === "project-scope"
        ? "Project settings override enabledModels"
        : "At least one model must stay enabled";
      return Response.json({ error, reason: result.reason }, { status: 409 });
    }
    return Response.json(result.view);
  } catch {
    // SDK/storage errors may contain provider configuration and paths.
    return Response.json({ error: "Unable to save model selection. Check your configuration and try again." }, { status: 500 });
  }
}
