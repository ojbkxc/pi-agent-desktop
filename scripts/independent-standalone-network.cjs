/* Test-only Node preload: refuse non-loopback socket connections during the
 * standalone build/runtime rehearsal. Not a system firewall or sandbox. */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node CJS preload
const net = require("node:net");
const connect = net.Socket.prototype.connect;
const loopback = host => host === undefined || host === null || host === "localhost" || host === "127.0.0.1" || host === "::1";
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === "object" && first !== null ? first : typeof first === "number" ? { host: typeof args[1] === "string" ? args[1] : undefined } : { path: first };
  if (options.path && process.env.PI_INDEPENDENT_STRICT_LOOPBACK === "1") throw new Error("Standalone rehearsal refuses Unix socket connection");
  if (!options.path && !loopback(options.host)) throw new Error("Standalone rehearsal refuses non-loopback Node socket connection");
  return connect.apply(this, args);
};
