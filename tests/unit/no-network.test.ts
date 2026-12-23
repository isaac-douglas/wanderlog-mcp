import { once } from "node:events";
import { createServer, get } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

// Reserved names and addresses, so nothing real is reached even if the guard is broken
const refused = (host: string) => `unit tests may not connect to ${host}`;

async function errorFrom(emitter: NodeJS.EventEmitter): Promise<unknown> {
  const [err] = (await once(emitter, "error")) as unknown[];
  return err;
}

describe("unit tests cannot reach the network", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["net", () => netConnect(443, "wanderlog.invalid"), "wanderlog.invalid"],
    ["net, by address", () => netConnect({ port: 443, host: "192.0.2.1" }), "192.0.2.1"],
    ["tls", () => tlsConnect({ port: 443, host: "wanderlog.invalid" }), "wanderlog.invalid"],
    ["http", () => get("http://wanderlog.invalid/"), "wanderlog.invalid"],
    ["the ws package", () => new WebSocket("wss://wanderlog.invalid/"), "wanderlog.invalid"],
  ])("refuses a connection through %s", async (_case, open, host) => {
    await expect(errorFrom(open())).resolves.toMatchObject({ message: refused(host) });
  });

  // The global WebSocket hides why it failed, so aim it at a server it could otherwise reach:
  // the guard does not count this spelling of 127.0.0.1 as local
  it("refuses the global WebSocket", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    let reached = 0;
    server.on("connection", () => reached++);
    const { port } = server.address() as AddressInfo;

    const socket = new globalThis.WebSocket(`ws://0.0.0.0:${String(port)}/`);
    const outcome = await new Promise<string>((resolve) => {
      socket.addEventListener("open", () => {
        resolve("open");
      });
      socket.addEventListener("error", () => {
        resolve("error");
      });
    });

    server.close();
    expect({ outcome, reached }).toEqual({ outcome: "error", reached: 0 });
  });

  it.each([
    ["a string", "https://wanderlog.invalid/api/user"],
    ["a URL", new URL("https://wanderlog.invalid/api/user")],
    ["a Request", new Request("https://wanderlog.invalid/api/user")],
  ])("refuses fetch given %s", async (_case, input) => {
    await expect(fetch(input)).rejects.toMatchObject({
      cause: { message: refused("wanderlog.invalid") },
    });
  });

  it.each(["127.0.0.1", "localhost"])("still reaches a server on %s", async (host) => {
    const server = createServer((_req, res) => res.end("here")).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;

    const response = await fetch(`http://${host}:${String(port)}/`);

    await expect(response.text()).resolves.toBe("here");
    server.closeAllConnections();
    server.close();
  });

  it("refuses a connection while the timers are fake", async () => {
    vi.useFakeTimers();

    const error = await errorFrom(netConnect(443, "wanderlog.invalid"));

    expect(error).toMatchObject({ message: refused("wanderlog.invalid") });
  });

  it.each([
    ["NODE_USE_ENV_PROXY", "1"],
    ["NODE_OPTIONS", "--use-env-proxy"],
  ])("will not run when %s turns on the environment's proxy", async (name, value) => {
    vi.stubEnv(name, value);
    vi.resetModules();

    await expect(import("../support/no-network.ts")).rejects.toThrow("unset NODE_USE_ENV_PROXY");
  });
});
