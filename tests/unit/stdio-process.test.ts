// The stdio server as a client runs it: a child process, which must end when the client goes,
// close its socket, and not cut off a change it is still saving.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { FakeWanderlog, SESSION_SECRET } from "../support/fake-wanderlog.ts";

// A child compiles the source as it starts, which takes long on a loaded machine
const START_MS = 30_000;
vi.setConfig({ testTimeout: START_MS, hookTimeout: START_MS });

let fake: FakeWanderlog;
let child: ChildProcessWithoutNullStreams;
let stderr: string;
let replies: { id?: number }[];
let exit: Promise<unknown[]>;

const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
const call = (id: number, name: string, args: object) =>
  send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const reply = (id: number) =>
  vi.waitFor(
    () => {
      expect(replies.map((message) => message.id)).toContain(id);
    },
    { timeout: START_MS },
  );

/** Starts the server and waits until it has answered `initialize`. */
async function launch(env: Record<string, string> = {}): Promise<void> {
  child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    env: {
      ...process.env,
      WANDERLOG_COOKIE: SESSION_SECRET,
      WANDERLOG_BASE_URL: fake.baseUrl,
      WANDERLOG_WS_BASE_URL: fake.wsBaseUrl,
      ...env,
    },
  });
  exit = once(child, "exit");
  stderr = "";
  replies = [];
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.on("error", () => undefined);
  createInterface({ input: child.stdout }).on("line", (line) => {
    replies.push(JSON.parse(line) as { id?: number });
  });
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stdio-process-test", version: "0" },
    },
  });
  await reply(1);
}

beforeEach(async () => {
  fake = await FakeWanderlog.start();
  fake.addTrip(queenstownTrip);
});

afterEach(async () => {
  child.kill("SIGKILL");
  await fake.close();
});

async function assertEnded(reason: string): Promise<void> {
  expect(await exit).toEqual([0, null]);
  expect(stderr).toContain(`[wanderdog] ${reason}, shutting down\n`);
  await vi.waitFor(() => {
    expect(fake.connectionCount).toBe(0);
  });
}

const addNote = () =>
  call(3, "wanderlog_add_note", { trip_key: queenstownTrip.key, text: "Bring a coat" });

/** Holds the next edit back until the returned function is called. */
function holdNextEdit(): { received: Promise<void>; release: () => void } {
  let arrived!: () => void;
  let release!: () => void;
  const received = new Promise<void>((resolve) => (arrived = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  fake.beforeNextOp(() => {
    arrived();
    return released;
  });
  return { received, release };
}

describe("stdio server lifecycle", () => {
  beforeEach(async () => {
    await launch();
    // Opens the trip's socket, which alone keeps the process alive
    call(2, "wanderlog_get_trip", { trip_key: queenstownTrip.key });
    await reply(2);
    expect(fake.connectionCount).toBe(1);
  });

  it("answers a read still pending when stdin closes", async () => {
    const hold = fake.holdNextRequest("/api/tripPlans/home");
    call(3, "wanderlog_list_trips", {});
    await hold.received;

    child.stdin.end();
    await vi.waitFor(() => {
      expect(stderr).toContain("shutting down");
    });
    hold.release();

    expect(await exit).toEqual([0, null]);
    expect(replies.map((message) => message.id)).toContain(3);
  });

  it("does not wait long for a read that stays unanswered", async () => {
    const hold = fake.holdNextRequest("/api/tripPlans/home");
    call(3, "wanderlog_list_trips", {});
    await hold.received;
    const asked = Date.now();

    child.stdin.end();

    expect(await exit).toEqual([0, null]);
    expect(Date.now() - asked).toBeLessThan(8_000);
  });
  it("ends when the client closes stdin", async () => {
    child.stdin.end();

    await assertEnded("stdin closed");
  });

  it("ends when the client stops reading", async () => {
    child.stdout.destroy();
    call(3, "wanderlog_list_trips", {});

    await assertEnded("stdout closed");
  });

  it.each(["SIGINT", "SIGTERM"] as const)("ends on %s", async (signal) => {
    child.kill(signal);

    await assertEnded(`${signal} received`);
  });

  it.each([
    ["stdin closes", () => child.stdin.end()],
    ["told to terminate", () => child.kill("SIGTERM")],
  ])("finishes the change it is saving when %s", async (_case, leave) => {
    const edit = holdNextEdit();
    addNote();
    await edit.received;

    leave();
    await vi.waitFor(() => {
      expect(stderr).toContain("shutting down");
    });
    expect(child.exitCode).toBeNull();
    edit.release();

    expect(await exit).toEqual([0, null]);
    expect(JSON.stringify(fake.trip(queenstownTrip.key))).toContain("Bring a coat");
    expect(replies.map((message) => message.id)).toContain(3);
  });
});

describe("stdio server whose sign-in check gets no answer", () => {
  beforeEach(async () => {
    fake.holdNextRequest("/api/user");
    await launch();
  });

  it.each([
    ["stdin closes", () => child.stdin.end(), "stdin closed"],
    ["told to terminate", () => child.kill("SIGTERM"), "SIGTERM received"],
  ])("still ends at once when %s", async (_case, leave, reason) => {
    const left = Date.now();
    leave();

    expect(await exit).toEqual([0, null]);
    expect(Date.now() - left).toBeLessThan(8_000);
    expect(stderr).toContain(`[wanderdog] ${reason}, shutting down\n`);
    // Not by waiting the sign-in check out
    expect(stderr).not.toContain("auth probe failed");
  });
});
