import { createAgentSessionServices as piCreateServices, createAgentSessionFromServices as piCreateSession } from "@earendil-works/pi-coding-agent";
import { bindAppSessionFactory } from "./app-session-factory-contract";

// Stable app construction still delegates to the exact installed SDK.
const stableFactory = bindAppSessionFactory({
  createAgentSessionServices: piCreateServices,
  createAgentSessionFromServices: piCreateSession,
});
export const { createAgentSessionServices, createAgentSessionFromServices } = stableFactory;
