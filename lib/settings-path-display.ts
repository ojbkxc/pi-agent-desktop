import { sep } from "node:path";
import { userHome } from "./user-home";

/** `~/.pi/agent/settings.json` reads better in a banner than the full path. */
export function displaySettingsPath(path: string): string {
  // Even path display logic can make Next's tracer enumerate a static home path.
  const home = userHome();
  if (!home || !path.startsWith(home)) return path;
  const rest = path.slice(home.length);
  return rest === "" || rest.startsWith(sep) ? `~${rest}` : path;
}
