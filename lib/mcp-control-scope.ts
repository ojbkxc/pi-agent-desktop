// Application-owned control-plane scope. SDK validation and actual connection
// adapters stay where they are; settings mutations only use approved file
// targets and recheck admission synchronously inside the writer's lock.
import { defaultAgentDir } from "./agent-dir";
import type { McpScope } from "./api-types";
import { isMcpDisabledByOperator, MCP_DISABLE_VARIABLE } from "./builtin-extensions";
import { isExistingFilePathAllowed } from "./file-access";
import type { McpConfigFileTarget } from "./mcp-config-file";
import {
  mcpEntryRefusal,
  mcpProjectTrustRefusal,
  type McpEntryRefusal,
  type McpRequestProject,
} from "./mcp-entry-request";

export interface McpControlScope {
  agentDir: string;
  project?: McpRequestProject;
  writeTarget(scope: McpScope): McpConfigFileTarget | McpEntryRefusal;
}

export function openMcpControlScope(project?: McpRequestProject, agentDir = defaultAgentDir()): McpControlScope {
  function checkAdmission(scope: McpScope): McpEntryRefusal | undefined {
    if (isMcpDisabledByOperator()) return mcpEntryRefusal(409, "mcp-off", `${MCP_DISABLE_VARIABLE} is set, so Pi Web changes no MCP server`);
    if (scope === "global") return undefined;
    if (!project) return mcpEntryRefusal(400, "invalid-request", "A project server needs the project's cwd");
    if (!isExistingFilePathAllowed(project.cwd, project.allowedRoots)) return mcpEntryRefusal(403, "cwd-denied", "Access denied");
    return mcpProjectTrustRefusal(project.cwd, agentDir, "The project is not trusted, so its .pi/mcp.json is not changed");
  }
  return {
    agentDir,
    ...(project ? { project } : {}),
    writeTarget(scope) {
      const refused = checkAdmission(scope);
      if (refused) return refused;
      const authorize = () => {
        const current = checkAdmission(scope);
        if (current) throw current;
      };
      if (scope === "global") return { scope, agentDir, authorize };
      // Admission above already checked this, but keep the structural branch
      // explicit instead of allowing a non-null assertion to invent a path.
      if (!project) return mcpEntryRefusal(400, "invalid-request", "A project server needs the project's cwd");
      return { scope, cwd: project.cwd, allowedRoots: project.allowedRoots, authorize };
    },
  };
}
