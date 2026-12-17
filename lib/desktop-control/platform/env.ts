// Child-process environment for desktop-control helpers.

import { sanitizeProjectCommandEnvironment } from "../../project-command-env";

/**
 * Environment handed to screen-capture and input helpers.
 *
 * The spawn helpers only need ordinary session variables (`PATH`, `HOME`,
 * `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, `XDG_RUNTIME_DIR`, ...). Host
 * secrets and server-private variables (`PI_WEB_PASSWORD`,
 * `PI_DESKTOP_API_TOKEN`, `__NEXT_PRIVATE_*`, `PORT`, `NODE_ENV`, ...) must
 * never reach them, so the strip list is the repository's shared one from
 * `lib/project-command-env.ts` &mdash; not a local copy that could drift.
 */
export function buildChildEnvironment(
  baseEnvironment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return sanitizeProjectCommandEnvironment(baseEnvironment, platform);
}
