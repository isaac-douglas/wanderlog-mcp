// Setup file for unit tests: connections to anything but this machine fail. Without it, a mutant
// that drops a test's base URL reaches the real wanderlog.com. The live tests have their own
// vitest config, which does not load this.
import { Socket } from "node:net";

const isLocal = (host: string) => /^(localhost|\[?::1\]?|127(\.\d+){3})$/.test(host);
const refusal = (host: string) => new Error(`unit tests may not connect to ${host}`);

/** The host `Socket#connect` was asked for; undefined for a Unix socket or pipe. */
function hostOf([first, second]: unknown[]): string | undefined {
  // net.connect() passes its arguments on already gathered into an array
  if (Array.isArray(first)) return hostOf(first);
  if (typeof first === "string") return undefined;
  if (typeof first === "number") return typeof second === "string" ? second : "localhost";
  const { host, path } = first as { host?: string; path?: string | null };
  // As `net` reads it: http leaves an empty or null path on a TCP connection
  if (path) return undefined;
  return host === undefined || host === "" ? "localhost" : host;
}

// Node then tunnels through the proxy, which may be local, so no socket shows where it leads
if (
  process.env["NODE_USE_ENV_PROXY"] === "1" ||
  [...process.execArgv, process.env["NODE_OPTIONS"]].join(" ").includes("--use-env-proxy")
) {
  throw new Error("unset NODE_USE_ENV_PROXY (or --use-env-proxy) to run the unit tests");
}

function guard(): void {
  // Tests fake the timers, which would hold back the refusal
  const later = setImmediate;
  // Under http, tls, the `ws` package, the global WebSocket and fetch alike
  const connect = Reflect.get(Socket.prototype, "connect") as (...args: unknown[]) => Socket;
  Reflect.set(Socket.prototype, "connect", function (this: Socket, ...args: unknown[]): Socket {
    const host = hostOf(args);
    if (host === undefined || isLocal(host)) return Reflect.apply(connect, this, args);
    // Still "connecting", so writes wait for the error instead of failing first
    Reflect.set(this, "connecting", true);
    later(() => this.destroy(refusal(host)));
    return this;
  });
}

// Setup files run again for every test file a reused worker takes
const installed = Symbol.for("wanderlog-mcp.no-network");
if (!(installed in Socket.prototype)) {
  guard();
  Reflect.set(Socket.prototype, installed, true);
}
