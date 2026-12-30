import { join } from "node:path";
import { independentEnvironment } from "./independent-dev.mjs";

/** Isolate the app server's filesystem defaults, not the Playwright installation. */
export function createE2EServerEnv(parentEnv, profileRoot, mode) {
  const independent=parentEnv.PI_AGENT_INDEPENDENT_DEV==="1"||parentEnv.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV==="1";
  const home = join(profileRoot, "home");
  const agentDir=independent?join(home,".pi","agent"):profileRoot;
  const env = {
    ...(independent?independentEnvironment(parentEnv,profileRoot,{server:true}):parentEnv),
    HOME: home,
    USERPROFILE: home,
    PI_AGENT_HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DOWNLOAD_DIR: join(home, "Downloads"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    NODE_ENV: mode === "dev" ? "development" : "production",
    PI_WEB_PASSWORD: "",
    // E2E must never dial out to Cloudflare; the tunnel also needs a saved config,
    // which the isolated agent dir does not have.
    PI_WEB_DISABLE_TUNNEL: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    // The app's own error reports and usage data (lib/telemetry/): never from a test server.
    PI_WEB_TELEMETRY: "0",
  };
  // Desktop shells export their serialized config; Next must read this checkout's
  // next.config.ts instead. An inherited offline flag also changes app behavior.
  delete env.__NEXT_PRIVATE_ORIGIN;
  delete env.__NEXT_PRIVATE_STANDALONE_CONFIG;
  delete env.PI_OFFLINE;
  if(!independent)delete env.PI_INDEPENDENT_DATA_ROOT;
  if(independent)delete env.PORT; // the E2E server owns its explicit ephemeral port
  return env;
}
