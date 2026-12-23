import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { FakeWanderlog, SESSION_SECRET } from "../../support/fake-wanderlog.ts";
import { applyStrict, rebase, type Component } from "../../support/json0-document.ts";
import { KEY, lisbonTrip } from "../../support/trips.ts";
import { must } from "../../support/must.ts";
import { rawText } from "../../support/raw-text.ts";

// The fake is the oracle for every other e2e test, so its strictness is tested too.
const doc = {
  title: "Trip",
  list: ["a", "b"],
  text: { ops: [{ insert: "hello\n" }] },
};

describe("fake server's op validation", () => {
  it.each<[string, Component]>([
    ["wrong od", { p: ["title"], od: "Other", oi: "New" }],
    ["od of a missing key", { p: ["nope"], od: "x" }],
    ["oi over an existing key without od", { p: ["title"], oi: "New" }],
    ["wrong ld", { p: ["list", 0], ld: "b" }],
    ["li past the end", { p: ["list", 3], li: "c" }],
    ["lm past the end", { p: ["list", 0], lm: 2 }],
    ["missing parent", { p: ["budget", "expenses", 0], li: {} }],
    ["unknown op shape", { p: ["title"], r: "x" }],
    ["delta past the text", { p: ["text"], t: "rich-text", o: [{ delete: 7 }] }],
    ["unknown subtype", { p: ["text"], t: "nope", o: [] }],
  ])("rejects %s", (_name, component) => {
    expect(() => applyStrict(doc, [component])).toThrow(/^Invalid op/);
  });

  it("applies a batch all-or-nothing", () => {
    const ops = [
      { p: ["list", 0], ld: "a" },
      { p: ["list", 0], ld: "a" },
    ];
    expect(() => applyStrict(doc, ops)).toThrow("ld does not match");
    expect(doc.list).toEqual(["a", "b"]);
  });

  it("composes rich text and rebases a stale insert past an earlier one", () => {
    const mine = [{ p: ["list", 1], li: "mine" }];
    const theirs = [{ p: ["list", 0], li: "theirs" }];
    expect(applyStrict(applyStrict(doc, theirs), rebase(mine, theirs)).list).toEqual([
      "theirs",
      "a",
      "mine",
      "b",
    ]);
    const edit = [{ p: ["text"], t: "rich-text", o: [{ retain: 5 }, { insert: "!" }] }];
    expect(applyStrict(doc, edit).text).toEqual({ ops: [{ insert: "hello!\n" }] });
  });
});

it("sends a transformed rich-text payload as a Delta, as live does", () => {
  const type = (value: string) => [{ p: ["text"], t: "rich-text", o: [{ insert: value }] }];
  const [transformed] = rebase(type("B"), type("A"));
  expect(must(transformed)["o"]).toEqual({ ops: [expect.anything(), { insert: "B" }] });
  const merged = applyStrict(applyStrict(doc, type("A")), [must(transformed)]);
  expect(merged.text).toEqual({ ops: [{ insert: "ABhello\n" }] });
});

it("puts the later of two inserts at one index first, as live does", () => {
  const first = [{ p: ["list", 0], li: "first" }];
  const later = [{ p: ["list", 0], li: "later" }];
  const merged = applyStrict(applyStrict(doc, first), rebase(later, first));
  expect(merged.list).toEqual(["later", "first", "a", "b"]);
});

/** The fields of a server frame that these tests read. */
interface Frame {
  a?: string;
  error?: unknown;
}

/** A bare protocol client: collects frames and lets the test await a given count. */
async function connect(fake: FakeWanderlog, onOpen?: (send: (frame: object) => void) => void) {
  const socket = new WebSocket(
    `${fake.wsBaseUrl}/api/tripPlans/wsOverall/${KEY}?clientSchemaVersion=2`,
    {
      headers: { cookie: `connect.sid=${SESSION_SECRET}` },
    },
  );
  const frames: Frame[] = [];
  let wake: () => void = () => undefined;
  socket.on("message", (raw) => {
    frames.push(JSON.parse(rawText(raw)) as Frame);
    wake();
  });
  const received = async (count: number) => {
    while (frames.length < count) await new Promise<void>((resolve) => (wake = resolve));
    return frames;
  };
  const send = (frame: object) => {
    socket.send(JSON.stringify(frame));
  };
  await new Promise<void>((resolve) =>
    socket.once("open", () => {
      onOpen?.(send);
      resolve();
    }),
  );
  return { socket, frames, received, send };
}

describe("fake server's protocol", () => {
  async function started() {
    const fake = await FakeWanderlog.start();
    fake.addTrip(lisbonTrip());
    return fake;
  }

  // Live is inconsistent here, so a client must not rely on it
  it("ignores and reports a handshake sent without waiting for init", async () => {
    const fake = await started();
    const client = await connect(fake, (send) => {
      send({ a: "hs" });
    });
    await client.received(1);
    client.send({ a: "s", c: "TripPlans", d: KEY });

    expect((await client.received(2)).map((frame) => frame.a)).toEqual(["init", "s"]);
    expect(fake.problems).toEqual(['frame before init {"a":"hs"}']);
    await fake.close();
  });

  it("refuses a version from the future with the live error code", async () => {
    const fake = await started();
    const client = await connect(fake);
    await client.received(1);
    client.send({ a: "op", d: KEY, v: 99, seq: 1, op: [{ p: ["title"], od: "x", oi: "y" }] });

    expect(must((await client.received(2))[1]).error).toEqual({
      code: "ERR_OP_VERSION_NEWER_THAN_CURRENT_SNAPSHOT",
      message: "Invalid op submitted. Op version newer than current snapshot",
    });
    await fake.close();
  });

  it("refuses and reports a subscribe that names no trip", async () => {
    const fake = await started();
    const client = await connect(fake);
    await client.received(1);
    client.send({ a: "s", c: "TripPlans" });

    expect(must((await client.received(2))[1]).error).toHaveProperty("message", expect.any(String));
    expect(fake.problems).toEqual(["subscribe to unknown trip undefined"]);
    await fake.close();
  });

  it.each(["not json", "null"])("closes on and reports the frame %s", async (text) => {
    const fake = await started();
    const client = await connect(fake);
    await client.received(1);
    const closed = new Promise((resolve) => client.socket.once("close", resolve));
    client.socket.send(text);

    await closed;
    expect(fake.problems).toEqual([`malformed frame ${text}`]);
    await fake.close();
  });

  it.each(["d", "v", "seq", "op"])("refuses and reports an op frame without %s", async (field) => {
    const fake = await started();
    const client = await connect(fake);
    await client.received(1);
    const frame = { a: "op", d: KEY, v: 1, seq: 1, op: [] };
    client.send(Object.fromEntries(Object.entries(frame).filter(([name]) => name !== field)));

    const message = `op frame without ${field}`;
    expect(must((await client.received(2))[1]).error).toEqual({
      code: "ERR_OT_OP_NOT_APPLIED",
      message,
    });
    expect(fake.problems).toEqual([`rejected op: ${message}`]);
    expect(fake.ops).toEqual([]);
    await fake.close();
  });
});
