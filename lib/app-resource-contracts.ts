/** App-owned, serialized configuration/diagnostic DTOs. Renderer and API
 * consumers do not need an SDK implementation to understand these values.
 * Existing SDK validation and credential/transport resolution stay in the
 * runtime adapter; pi-sdk-internals pins structural parity at compile time. */
export const APP_MCP_EXPOSURES = ["codemode", "deferred", "direct", "hidden"] as const;
export type McpExposure = (typeof APP_MCP_EXPOSURES)[number];

export interface ResourceCollision {
  resourceType: "extension" | "skill" | "prompt" | "theme";
  name: string;
  winnerPath: string;
  loserPath: string;
  winnerSource?: string;
  loserSource?: string;
}

export interface ResourceDiagnostic {
  type: "warning" | "error" | "collision";
  message: string;
  path?: string;
  collision?: ResourceCollision;
}
