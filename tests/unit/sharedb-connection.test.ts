import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ws from "ws";
import { ShareDBClient, ShareDBPool } from "../../src/transport/sharedb.ts";
import { must } from "../support/must.ts";
import { settlesAtOnce } from "../support/settles-at-once.ts";

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");

  class FakeWebSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    static instances: FakeWebSocket[] = [];

    readyState = FakeWebSocket.CONNECTING;
    readonly sent: Record<string, unknown>[] = [];

    constructor() {
      super();
      FakeWebSocket.instances.push(this);
    }

    send(data: string): void {
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error("WebSocket is not open");
      this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }

    close(): void {
      this.terminate();
    }

    terminate(): void {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit("close", 1006);
    }

    open(): void {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open");
    }

    receive(frame: unknown): void {
      this.emit("message", Buffer.from(JSON.stringify(frame)));
    }

    sentActions(): unknown[] {
      return this.sent.map((f) => f["a"]);
    }
  }

  return { default: FakeWebSocket };
});

interface FakeSocket {
  readyState: number;
  sent: Record<string, unknown>[];
  send(data: string): void;
  emit(event: string, ...args: unknown[]): boolean;
  open(): void;
  receive(frame: unknown): void;
  terminate(): void;
  sentActions(): unknown[];
}
const FakeWebSocket = ws as unknown as { instances: FakeSocket[] };

const config = {
  cookieHeader: "connect.sid=test",
  wsBaseUrl: "wss://test",
  baseUrl: "https://test",
  userAgent: "test",
};
const INIT = { a: "init", id: "sess", protocol: 1, protocolMinor: 2, type: "json0" };
const HS = { a: "hs", id: "sess", protocol: 1, protocolMinor: 2, type: "json0" };
const SUBSCRIBE_ACK = { a: "s", c: "TripPlans", d: "tripA", data: { v: 7, data: { title: "t" } } };

const reconnectTimerOf = (client: ShareDBClient) =>
  (client as unknown as { reconnectTimer?: NodeJS.Timeout }).reconnectTimer;
const flush = () => vi.advanceTimersByTimeAsync(0);
const latestSocket = () => must(FakeWebSocket.instances.at(-1));

function completeHandshake(socket: FakeSocket): void {
  socket.open();
  socket.receive(INIT);
  // Fail here, rather than hang on a subscribe that will never settle
  expect(socket.sentActions()).toEqual(["hs"]);
  socket.receive(HS);
}

async function subscribedClient() {
  const client = new ShareDBClient(config, "tripA");
  const subscribed = client.subscribe();
  completeHandshake(latestSocket());
  await flush();
  latestSocket().receive(SUBSCRIBE_ACK);
  await settlesAtOnce(subscribed);
  return client;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ShareDBClient connection lifecycle", () => {
  it("sends the handshake only after the server's init frame", async () => {
    const client = new ShareDBClient(config, "tripA");
    const connected = client.connect();
    const socket = latestSocket();

    socket.open();
    expect(socket.sent).toEqual([]);

    socket.receive(INIT);
    expect(socket.sentActions()).toEqual(["hs"]);

    socket.receive(HS);
    await settlesAtOnce(expect(connected).resolves.toBeUndefined());
    client.close();
  });

  it("leaves no handshake timer behind when the socket closes first", async () => {
    const client = new ShareDBClient(config, "tripA");
    const connected = client.connect();

    latestSocket().terminate();

    await settlesAtOnce(expect(connected).rejects.toMatchObject({ code: "ws_closed" }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not repeat the handshake on a second init", async () => {
    const client = await subscribedClient();

    latestSocket().receive(INIT);

    expect(latestSocket().sentActions()).toEqual(["hs", "s"]);
    client.close();
  });

  it("ignores late events from a socket that has been replaced", async () => {
    const client = new ShareDBClient(config, "tripA");
    const first = client.connect();
    const staleSocket = latestSocket();
    const firstFailed = expect(first).rejects.toMatchObject({ code: "ws_timeout" });
    await vi.advanceTimersByTimeAsync(10_000);
    await settlesAtOnce(firstFailed);

    const subscribed = client.subscribe();
    const current = latestSocket();
    expect(current).not.toBe(staleSocket);
    completeHandshake(current);
    await flush();
    current.receive(SUBSCRIBE_ACK);
    await settlesAtOnce(subscribed);

    const timerBefore = reconnectTimerOf(client);
    expect(() => {
      staleSocket.emit("open");
      staleSocket.emit("message", Buffer.from(JSON.stringify(INIT)));
      staleSocket.emit("close", 1006);
    }).not.toThrow();
    expect(client.isSubscribed).toBe(true);
    expect(reconnectTimerOf(client)).toBe(timerBefore);

    // The reconnect scheduled by the timed-out attempt finds the live socket.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(client.isSubscribed).toBe(true);
    client.close();
  });

  it("shares one socket between the reconnect timer and an in-flight connect()", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();
    expect(reconnectTimerOf(client)).toBeDefined();

    const toolConnect = client.connect();
    expect(FakeWebSocket.instances).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    completeHandshake(latestSocket());
    await settlesAtOnce(toolConnect);
    await flush();
    latestSocket().receive(SUBSCRIBE_ACK);
    await flush();
    expect(client.isSubscribed).toBe(true);
    client.close();
  });

  it("does not leak a rejection when resubscribing after a reconnect fails", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();

    await vi.advanceTimersByTimeAsync(1_000);
    const reconnected = latestSocket();
    completeHandshake(reconnected);
    await flush();
    expect(reconnected.sentActions()).toEqual(["hs", "s"]);

    reconnected.receive({ error: { message: "boom" } });
    await flush();

    expect(client.isSubscribed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(reconnectTimerOf(client)).toBeUndefined();
    client.close();
  });

  it("deduplicates concurrent subscribe() calls into one request", async () => {
    const client = new ShareDBClient(config, "tripA");
    const a = client.subscribe();
    const b = client.subscribe();
    const socket = latestSocket();
    completeHandshake(socket);
    await flush();

    expect(socket.sentActions().filter((x) => x === "s")).toHaveLength(1);
    socket.receive(SUBSCRIBE_ACK);
    await settlesAtOnce(
      expect(Promise.all([a, b])).resolves.toEqual([{ title: "t" }, { title: "t" }]),
    );
    client.close();
  });
});

describe("ShareDBClient connect failures", () => {
  it.each([
    [401, { code: "auth_expired" }],
    [403, { code: "auth_expired" }],
    [502, { code: "ws_upgrade_failed", message: "WebSocket upgrade failed: 502" }],
  ])("maps a %i upgrade response", async (statusCode, expected) => {
    const connected = new ShareDBClient(config, "tripA").connect();
    latestSocket().emit("unexpected-response", {}, { statusCode });
    await settlesAtOnce(expect(connected).rejects.toMatchObject(expected));
  });

  it("rejects with the socket error's code and none of its text", async () => {
    const connected = new ShareDBClient(config, "tripA").connect();
    latestSocket().emit("error", Object.assign(new Error("header text"), { code: "ECONNREFUSED" }));
    await settlesAtOnce(
      expect(connected).rejects.toMatchObject({
        code: "ws_error",
        message: "WebSocket connection failed (ECONNREFUSED)",
      }),
    );
  });

  it("rejects when the handshake cannot be sent", async () => {
    const connected = new ShareDBClient(config, "tripA").connect();
    latestSocket().receive(INIT); // still CONNECTING, so send() throws
    await settlesAtOnce(expect(connected).rejects.toThrow("WebSocket connection failed"));
  });

  it.each([
    ["a bare rejection", { code: 4002 }, "Wanderlog rejected the request (4002)", "ws_rejected"],
    [
      "a string error frame",
      { error: "no such trip" },
      "Wanderlog reported a WebSocket error",
      "ws_error",
    ],
  ])("rejects on %s", async (_case, frame, message, code) => {
    const connected = new ShareDBClient(config, "tripA").connect();
    const socket = latestSocket();
    socket.open();
    socket.receive(INIT);
    socket.receive(frame);
    await settlesAtOnce(
      expect(connected).rejects.toMatchObject({
        code,
        message,
      }),
    );
  });

  it("ignores frames that aren't JSON objects", async () => {
    const client = new ShareDBClient(config, "tripA");
    const connected = client.connect();
    const socket = latestSocket();
    socket.open();
    socket.emit("message", Buffer.from("not json"));
    socket.receive(null);
    socket.receive(42);
    socket.receive(INIT);
    socket.receive(HS);
    await settlesAtOnce(expect(connected).resolves.toBeUndefined());
    client.close();
  });
});

describe("ShareDBClient subscribe", () => {
  it("returns the cached snapshot without asking again", async () => {
    const client = await subscribedClient();
    await settlesAtOnce(expect(client.subscribe()).resolves.toEqual({ title: "t" }));
    expect(latestSocket().sentActions()).toEqual(["hs", "s"]);
    expect(client.version).toBe(7);
    client.close();
  });

  it("fails when the subscribe ack has no snapshot", async () => {
    const client = new ShareDBClient(config, "tripA");
    const subscribed = client.subscribe();
    completeHandshake(latestSocket());
    await flush();
    latestSocket().receive({ a: "s", c: "TripPlans", d: "tripA" });
    await settlesAtOnce(expect(subscribed).rejects.toMatchObject({ code: "subscribe_failed" }));
    expect(client.isSubscribed).toBe(false);
    client.close();
  });

  it("times out when the server never acks the subscribe", async () => {
    const client = new ShareDBClient(config, "tripA");
    const subscribed = client.subscribe();
    const failed = expect(subscribed).rejects.toMatchObject({ code: "subscribe_timeout" });
    completeHandshake(latestSocket());
    await vi.advanceTimersByTimeAsync(10_000);
    await settlesAtOnce(failed);
    client.close();
  });

  it("ignores an unsolicited subscribe ack and unknown frame types", async () => {
    const client = await subscribedClient();
    latestSocket().receive({ ...SUBSCRIBE_ACK, data: { v: 99, data: { title: "other" } } });
    latestSocket().receive({ a: "p", c: "TripPlans", d: "tripA" });
    await settlesAtOnce(expect(client.subscribe()).resolves.toEqual({ title: "t" }));
    expect(client.version).toBe(7);
    client.close();
  });
});

describe("ShareDBClient remote ops", () => {
  const remoteOp = [{ p: ["title"], od: "t", oi: "Renamed in the browser" }];

  const browserOp = (v: number, op: unknown[] = remoteOp) => ({
    a: "op",
    c: "TripPlans",
    d: "tripA",
    v,
    src: "browser",
    seq: 3,
    op,
  });
  const listening = async () => {
    const client = await subscribedClient();
    const listener = vi.fn();
    client.on("remoteOp", listener);
    return { client, listener };
  };

  it("emits another client's op at the current version and moves past it", async () => {
    const { client, listener } = await listening();

    latestSocket().receive(browserOp(7));

    expect(listener).toHaveBeenCalledWith(remoteOp, 8);
    expect(client.version).toBe(8);
    expect(client.needsRefetch).toBe(false);
    client.close();
  });

  it("ignores an op at a version it already has", async () => {
    const { client, listener } = await listening();

    latestSocket().receive(browserOp(7));
    latestSocket().receive(browserOp(7));
    latestSocket().receive(browserOp(6));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(client.version).toBe(8);
    expect(client.needsRefetch).toBe(false);
    client.close();
  });

  it("asks for a fresh snapshot instead of applying an op past a gap", async () => {
    const { client, listener } = await listening();

    latestSocket().receive(browserOp(8));

    expect(listener).not.toHaveBeenCalled();
    expect(client.version).toBe(7);
    expect(client.needsRefetch).toBe(true);
    client.close();
  });

  it("asks for no fresh snapshot before anything has arrived", () => {
    expect(new ShareDBClient(config, "tripA").needsRefetch).toBe(false);
  });

  it("ignores a frame that is not an object", async () => {
    const { client, listener } = await listening();

    latestSocket().receive(null);
    latestSocket().receive(browserOp(7));

    expect(listener).toHaveBeenCalledTimes(1);
    client.close();
  });

  it("asks for a fresh snapshot when an op arrives before anyone listens", async () => {
    const client = await subscribedClient();

    latestSocket().receive(browserOp(7));

    expect(client.version).toBe(7);
    expect(client.needsRefetch).toBe(true);
    client.close();
  });

  it("holds back a new snapshot while a write is waiting for its ack", async () => {
    const { client } = await listening();
    const write = client.submit(remoteOp);
    write.catch(() => undefined);

    latestSocket().receive(browserOp(8));

    expect(client.needsRefetch).toBe(false);
    client.close();
  });

  it("does not hold it back for a write that was never sent", async () => {
    const { client } = await listening();
    latestSocket().readyState = 3;
    await settlesAtOnce(expect(client.submit(remoteOp)).rejects.toThrow("not open"));

    latestSocket().receive(browserOp(8));

    expect(client.needsRefetch).toBe(true);
    client.close();
  });

  it("ignores frames that are not ops", async () => {
    const { client, listener } = await listening();

    for (const frame of [null, 5, HS, { a: "pp", d: "tripA" }]) latestSocket().receive(frame);

    expect(listener).not.toHaveBeenCalled();
    expect(client.needsRefetch).toBe(false);
    client.close();
  });

  it("is current again after a new subscription", async () => {
    const client = await subscribedClient();
    latestSocket().receive(browserOp(9));
    latestSocket().terminate();

    const again = client.subscribe();
    completeHandshake(latestSocket());
    await flush();
    latestSocket().receive(SUBSCRIBE_ACK);
    await settlesAtOnce(again);

    expect(client.needsRefetch).toBe(false);
    client.close();
  });

  it("takes an op without a seq for somebody else's", async () => {
    const { client, listener } = await listening();

    latestSocket().receive({ a: "op", c: "TripPlans", d: "tripA", v: 7, op: remoteOp });

    expect(listener).toHaveBeenCalledWith(remoteOp, 8);
    client.close();
  });

  it.each([{ create: { type: "json0", data: {} } }, { del: true }])(
    "needs a new snapshot after another client's frame without ops: %j",
    async (change) => {
      const { client, listener } = await listening();

      latestSocket().receive({
        a: "op",
        c: "TripPlans",
        d: "tripA",
        v: 7,
        src: "b",
        seq: 1,
        ...change,
      });

      expect(listener).not.toHaveBeenCalled();
      expect(client.needsRefetch).toBe(true);
      client.close();
    },
  );

  // A committed op takes a version even when it changes nothing
  it("counts an op frame that carries no operations, without emitting it", async () => {
    const { client, listener } = await listening();

    latestSocket().receive(browserOp(7, []));

    expect(listener).not.toHaveBeenCalled();
    expect(client.version).toBe(8);
    client.close();
  });
});

describe("ShareDBClient submit", () => {
  const op = [{ p: ["title"], od: "t", oi: "New title" }];
  const ack = (seq: number, { v = 7, src = "sess" } = {}) => ({
    a: "op",
    c: "TripPlans",
    d: "tripA",
    v,
    seq,
    src,
  });

  it("refuses to submit before subscribing", async () => {
    await settlesAtOnce(
      expect(new ShareDBClient(config, "tripA").submit(op)).rejects.toMatchObject({
        code: "not_subscribed",
      }),
    );
  });

  it("refuses an empty op", async () => {
    const client = await subscribedClient();
    await settlesAtOnce(expect(client.submit([])).rejects.toMatchObject({ code: "empty_op" }));
    client.close();
  });

  it("sends the op at the current version and adopts the version it was applied at", async () => {
    const client = await subscribedClient();
    const submitted = client.submit(op);

    expect(latestSocket().sent.at(-1)).toEqual({
      a: "op",
      c: "TripPlans",
      d: "tripA",
      v: 7,
      seq: 1,
      x: {},
      op,
    });
    // The server transformed our op past two concurrent ones before applying it
    latestSocket().receive(ack(1, { v: 9 }));
    await settlesAtOnce(expect(submitted).resolves.toBeUndefined());
    expect(client.version).toBe(10);
    client.close();
  });

  it("takes the session id from the handshake when the server sent no init", async () => {
    const client = new ShareDBClient(config, "tripA");
    const subscribed = client.subscribe();
    const socket = latestSocket();
    socket.open();
    socket.receive({ ...HS, id: "hs-session" });
    await flush();
    socket.receive(SUBSCRIBE_ACK);
    await settlesAtOnce(subscribed);

    const submitted = client.submit(op);
    socket.receive(ack(1, { src: "hs-session" }));
    await settlesAtOnce(expect(submitted).resolves.toBeUndefined());
    client.close();
  });

  it("does not mistake another session's op with the same seq for our ack", async () => {
    const client = await subscribedClient();
    const remote = vi.fn();
    client.on("remoteOp", remote);
    const submitted = client.submit(op);
    let settled = false;
    submitted.then(
      () => (settled = true),
      () => (settled = true),
    );

    latestSocket().receive({ ...ack(1, { v: 7, src: "browser" }), op });
    await flush();
    expect(settled).toBe(false);
    expect(remote).toHaveBeenCalledWith(op, 8);

    latestSocket().receive(ack(1, { v: 8 }));
    await settlesAtOnce(expect(submitted).resolves.toBeUndefined());
    expect(client.version).toBe(9);
    client.close();
  });

  it("fails only the op an error frame names by seq", async () => {
    const client = await subscribedClient();
    const first = client.submit(op);
    const second = client.submit(op);
    const timers = vi.getTimerCount();

    latestSocket().receive({ error: { code: "ERR_X", message: "Op rejected" }, seq: 1 });
    await settlesAtOnce(
      expect(first).rejects.toMatchObject({
        code: "ws_op_rejected",
        message: "Wanderlog rejected the edit (ERR_X)",
      }),
    );
    expect(vi.getTimerCount()).toBe(timers - 1);

    latestSocket().receive(ack(2));
    await settlesAtOnce(expect(second).resolves.toBeUndefined());
    client.close();
  });

  it.each([
    [
      "an error frame without a seq",
      { error: { code: "ERR_X", message: "boom" } },
      "ws_error",
      "Wanderlog reported a WebSocket error (ERR_X)",
    ],
    [
      "an error frame with an unknown seq",
      { error: { message: "boom" }, seq: 99 },
      "ws_error",
      "Wanderlog reported a WebSocket error",
    ],
    [
      "an error frame without a code",
      { error: {} },
      "ws_error",
      "Wanderlog reported a WebSocket error",
    ],
    [
      "a rate-limit rejection",
      { code: 4001, message: "Too many requests" },
      "rate_limited",
      "Wanderlog rejected the request (4001): too many requests",
    ],
  ])("fails every pending op on %s", async (_case, frame, code, message) => {
    const client = await subscribedClient();
    const results = Promise.allSettled([client.submit(op), client.submit(op)]);

    latestSocket().receive(frame);

    for (const result of await settlesAtOnce(results)) {
      expect(result).toMatchObject({ status: "rejected", reason: { code, message } });
    }
    client.close();
  });

  it("times out when the server never acks", async () => {
    const client = await subscribedClient();
    const failed = expect(client.submit(op)).rejects.toMatchObject({ code: "submit_timeout" });
    await vi.advanceTimersByTimeAsync(10_000);
    await settlesAtOnce(failed);
    client.close();
  });

  it("fails at once when the socket is no longer open", async () => {
    const client = await subscribedClient();
    latestSocket().readyState = 3;
    await settlesAtOnce(expect(client.submit(op)).rejects.toMatchObject({ code: "ws_not_open" }));
    client.close();
  });

  it("fails pending ops when the client is closed", async () => {
    const client = await subscribedClient();
    const submitted = client.submit(op);
    client.close();
    await settlesAtOnce(
      expect(submitted).rejects.toMatchObject({ code: "ws_closed", message: "Client closed" }),
    );
  });
});

describe("ShareDBClient after close()", () => {
  it("never opens another socket, even if a reconnect was in flight", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    client.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

/** The op frame the server would send; with an `op` it is a change to apply. */
const opFrame = (seq: number, extra: object = {}) => ({
  a: "op",
  c: "TripPlans",
  d: "tripA",
  v: 20,
  seq,
  src: "sess",
  ...extra,
});
const change = [{ p: ["title"], od: "t", oi: "u" }];

function remoteListener(client: ShareDBClient) {
  const listener = vi.fn();
  client.on("remoteOp", listener);
  return listener;
}

describe("ShareDBClient errors name what went wrong", () => {
  it.each([
    [
      "the handshake never finishes",
      async () => vi.advanceTimersByTimeAsync(10_000),
      "ShareDB handshake timeout",
    ],
    [
      "the socket closes first",
      () => {
        latestSocket().terminate();
        return Promise.resolve();
      },
      "WebSocket closed before ShareDB handshake completed",
    ],
  ])("when %s", async (_case, happen, message) => {
    const client = new ShareDBClient(config, "tripA");
    const failed = expect(client.connect()).rejects.toThrow(message);
    await happen();
    await settlesAtOnce(failed);
    client.close();
  });

  it("when an established socket closes under a pending op", async () => {
    const client = await subscribedClient();
    const failed = expect(client.submit(change)).rejects.toMatchObject({
      code: "ws_closed",
      message: "WebSocket closed",
    });
    latestSocket().terminate();
    await settlesAtOnce(failed);
    expect(client.isSubscribed).toBe(false);
    client.close();
  });

  it("when the socket refuses a frame", async () => {
    const client = await subscribedClient();
    latestSocket().send = () => {
      throw Object.assign(new Error("header text"), { code: "EPIPE" });
    };
    await settlesAtOnce(
      expect(client.submit(change)).rejects.toMatchObject({
        code: "ws_send_failed",
        message: "WebSocket send failed (EPIPE)",
      }),
    );
    client.close();
  });

  it("when an op cannot be sent", async () => {
    const client = await subscribedClient();
    latestSocket().readyState = 3;
    await settlesAtOnce(
      expect(client.submit(change)).rejects.toThrow("WebSocket is not open — cannot send frame"),
    );
    // The heartbeat alone is left
    expect(vi.getTimerCount()).toBe(1);
    client.close();
  });

  it("when a submit is not possible", async () => {
    await settlesAtOnce(
      expect(new ShareDBClient(config, "tripA").submit(change)).rejects.toThrow(
        "Cannot submit op before subscribing to the trip",
      ),
    );
    const client = await subscribedClient();
    await settlesAtOnce(
      expect(client.submit([])).rejects.toThrow("Cannot submit an empty op array"),
    );
    client.close();
  });

  it("when the subscribe is not answered properly", async () => {
    const client = new ShareDBClient(config, "tripA");
    const unanswered = expect(client.subscribe()).rejects.toThrow("Subscribe timeout");
    completeHandshake(latestSocket());
    await flush();
    expect(latestSocket().sent.at(-1)).toEqual({ a: "s", c: "TripPlans", d: "tripA" });
    await vi.advanceTimersByTimeAsync(10_000);
    await settlesAtOnce(unanswered);

    const empty = expect(client.subscribe()).rejects.toThrow("Subscribe ack missing snapshot");
    await flush();
    latestSocket().receive({ a: "s", c: "TripPlans", d: "tripA" });
    await settlesAtOnce(empty);
    client.close();
  });
});

describe("ShareDBClient socket and timer hygiene", () => {
  it("leaves no timer once connected, subscribed and acknowledged", async () => {
    const client = await subscribedClient();
    const submitted = client.submit(change);
    latestSocket().receive(opFrame(1));
    await settlesAtOnce(submitted);

    // The heartbeat alone is left
    expect(vi.getTimerCount()).toBe(1);
    client.close();
  });

  it("terminates a socket that fails to connect, and drops its timer", async () => {
    const failed = expect(new ShareDBClient(config, "tripA").connect()).rejects.toThrow(
      "WebSocket connection failed",
    );
    latestSocket().emit("error", new Error("refused"));
    await settlesAtOnce(failed);

    expect(latestSocket().readyState).toBe(3);
    // Only a socket that had connected is retried
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves closing an established socket that errors to the socket itself", async () => {
    const client = await subscribedClient();

    latestSocket().emit("error", new Error("late"));

    expect(latestSocket().readyState).toBe(1);
    client.close();
  });

  it("stops listening to a socket it replaces, but still absorbs its errors", async () => {
    const client = new ShareDBClient(config, "tripA");
    const failed = expect(client.connect()).rejects.toThrow("WebSocket connection failed");
    const old = latestSocket() as FakeSocket & { listenerCount(event: string): number };
    old.emit("error", new Error("refused"));
    await settlesAtOnce(failed);

    const second = client.connect();
    completeHandshake(latestSocket());
    await settlesAtOnce(second);

    expect(["message", "close", "unexpected-response"].map((e) => old.listenerCount(e))).toEqual([
      0, 0, 0,
    ]);
    expect(() => old.emit("error", new Error("very late"))).not.toThrow();
    client.close();
  });

  it("forgets every timer and pending request on close()", async () => {
    const client = await subscribedClient();
    const failed = expect(client.submit(change)).rejects.toThrow("Client closed");
    // The real socket reports "close" later, so nothing else may rely on it
    Object.assign(latestSocket(), { close: () => undefined });

    client.close();

    await settlesAtOnce(failed);
    expect(client.isSubscribed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a scheduled reconnect on close()", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();
    expect(vi.getTimerCount()).toBe(1);

    client.close();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops the timers of requests that a rejection fails", async () => {
    const client = new ShareDBClient(config, "tripA");
    const failed = expect(client.subscribe()).rejects.toMatchObject({ code: "rate_limited" });
    completeHandshake(latestSocket());
    await flush();
    latestSocket().receive({ code: 4001 });
    await settlesAtOnce(failed);

    // The heartbeat alone is left
    expect(vi.getTimerCount()).toBe(1);
    client.close();
  });

  it("does not reconnect after a normal close", async () => {
    const client = await subscribedClient();

    latestSocket().emit("close", 1000);

    expect(vi.getTimerCount()).toBe(0);
    expect(client.isSubscribed).toBe(false);
    client.close();
  });
});

describe("ShareDBClient incoming frames", () => {
  it("keeps the session id from init over the one in the handshake", async () => {
    const client = new ShareDBClient(config, "tripA");
    const subscribed = client.subscribe();
    const socket = latestSocket();
    socket.open();
    socket.receive(INIT);
    socket.receive({ ...HS, id: "other" });
    await flush();
    socket.receive(SUBSCRIBE_ACK);
    await settlesAtOnce(subscribed);

    const submitted = client.submit(change);
    socket.receive(opFrame(1));
    await settlesAtOnce(expect(submitted).resolves.toBeUndefined());
    client.close();
  });

  it("only treats a frame without an action as a bare rejection", async () => {
    const client = await subscribedClient();
    const submitted = client.submit(change);

    latestSocket().receive(opFrame(1, { code: 1 }));

    await settlesAtOnce(expect(submitted).resolves.toBeUndefined());
    client.close();
  });

  it("does not apply operations carried by another kind of frame", async () => {
    const client = await subscribedClient();
    const listener = remoteListener(client);

    latestSocket().receive({ ...opFrame(9, { op: change }), a: "p" });

    expect(listener).not.toHaveBeenCalled();
    client.close();
  });

  it("does not take a repeated ack as a new version", async () => {
    const client = await subscribedClient();
    const submitted = client.submit(change);
    latestSocket().receive(opFrame(1, { v: 7 }));
    await settlesAtOnce(submitted);

    latestSocket().receive(opFrame(1, { v: 3 }));

    expect(client.version).toBe(8);
    client.close();
  });

  // The server sometimes applies an op it reported as failed, or acks it too late
  it.each([
    [
      "rejected by seq",
      () => {
        latestSocket().receive({ error: { message: "no" }, seq: 1 });
        return Promise.resolve();
      },
    ],
    [
      "failed with everything else",
      () => {
        latestSocket().receive({ error: { message: "no" } });
        return Promise.resolve();
      },
    ],
    ["timed out", () => vi.advanceTimersByTimeAsync(10_000)],
  ])("applies our own op when it arrives after being %s", async (_case, fail) => {
    const client = await subscribedClient();
    const listener = remoteListener(client);
    const failed = expect(client.submit(change)).rejects.toBeInstanceOf(Error);
    await fail();
    await settlesAtOnce(failed);

    latestSocket().receive(opFrame(1, { v: 7, op: change }));

    expect(listener).toHaveBeenCalledExactlyOnceWith(change, 8);
    client.close();
  });
});

describe("ShareDBClient reconnect schedule", () => {
  /** Drops the socket, then fails each attempt, returning the wait before each one. */
  async function failedAttempts(count: number): Promise<number[]> {
    const waits: number[] = [];
    for (let i = 0; i < count; i++) {
      const before = FakeWebSocket.instances.length;
      let waited = 0;
      while (FakeWebSocket.instances.length === before && waited < 60_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        waited += 1_000;
      }
      waits.push(waited);
      latestSocket().emit("error", new Error("refused"));
      await flush();
    }
    return waits;
  }

  it("backs off exponentially to 30s, warning from the sixth failure", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();

    await expect(failedAttempts(6)).resolves.toEqual([1000, 2000, 4000, 8000, 16000, 30000]);

    // Each warning is logged when the attempt after that many failures is scheduled
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ["[wanderdog] Reconnection has failed 6 times consecutively. Delaying next attempt by 30s."],
      ["[wanderdog] Reconnection has failed 7 times consecutively. Delaying next attempt by 30s."],
    ]);
    client.close();
  });

  it("resubscribes, announces it, and starts the backoff again", async () => {
    const client = await subscribedClient();
    const reconnected = vi.fn();
    client.on("reconnected", reconnected);
    latestSocket().terminate();
    await failedAttempts(2);

    await vi.advanceTimersByTimeAsync(4_000);
    completeHandshake(latestSocket());
    await flush();
    latestSocket().receive(SUBSCRIBE_ACK);
    await flush();
    expect(reconnected).toHaveBeenCalledOnce();

    latestSocket().terminate();
    await expect(failedAttempts(1)).resolves.toEqual([1000]);
    client.close();
  });

  it("gives up, saying why, when the cookie is refused", async () => {
    const client = await subscribedClient();
    latestSocket().terminate();
    await vi.advanceTimersByTimeAsync(1_000);

    latestSocket().emit("unexpected-response", {}, { statusCode: 401 });
    await flush();

    expect(vi.getTimerCount()).toBe(0);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "[wanderdog] Permanent reconnection failure: Auth expired. Stopping reconnection.",
    );
    client.close();
  });
});

describe("ShareDBPool.closeAll", () => {
  it("forgets the clients it closes", () => {
    const pool = new ShareDBPool(config);
    const client = pool.get("tripA");

    pool.closeAll();

    expect(pool.has("tripA")).toBe(false);
    expect(pool.get("tripA")).not.toBe(client);
    pool.closeAll();
  });
});
