import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { WanderlogError } from "../../src/errors.ts";
import type { Json0Op } from "../../src/ot/apply.ts";
import { submitOp } from "../../src/tools/shared.ts";
import { ShareDBClient } from "../../src/transport/sharedb.ts";
import { settlesAtOnce } from "../support/settles-at-once.ts";

const ops: Json0Op[] = [{ p: ["days"], od: 3, oi: 5 }];

function makeFakeContext(failures: (Error | null)[]): {
  ctx: AppContext;
  submitCalls: () => number;
  invalidateCount: () => number;
  applyLocalOpCount: () => number;
} {
  let callIndex = 0;
  let invalidateCount = 0;
  let applyLocalOpCount = 0;

  const fakeClient = {
    isSubscribed: true,
    version: 0,
    submit(): Promise<void> {
      const failure = failures[callIndex++];
      if (failure) return Promise.reject(failure);
      this.version += 1;
      return Promise.resolve();
    },
  };
  const entry = {
    snapshot: {} as never,
    version: 0,
    geos: [],
  };

  const ctx = {
    pool: { get: () => fakeClient },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: () => {
        applyLocalOpCount++;
      },
      invalidate: () => {
        invalidateCount++;
      },
    },
  } as unknown as AppContext;

  return {
    ctx,
    submitCalls: () => callIndex,
    invalidateCount: () => invalidateCount,
    applyLocalOpCount: () => applyLocalOpCount,
  };
}

const rateLimitError = () =>
  new WanderlogError("Wanderlog rejected the request (4001): Too many requests", "rate_limited");

describe("submitOp rate-limit retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries after a rate_limited error and succeeds", async () => {
    const fake = makeFakeContext([rateLimitError(), null]);
    const promise = submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops));
    await vi.advanceTimersByTimeAsync(2_000);
    await settlesAtOnce(promise);
    expect(fake.submitCalls()).toBe(2);
    expect(fake.applyLocalOpCount()).toBe(1);
    expect(fake.invalidateCount()).toBe(0);
  });

  it("gives up after exhausting retries without invalidating the cache", async () => {
    const fake = makeFakeContext([
      rateLimitError(),
      rateLimitError(),
      rateLimitError(),
      rateLimitError(),
    ]);
    const promise = submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops));
    const assertion = expect(promise).rejects.toMatchObject({
      code: "rate_limited",
    });
    await vi.advanceTimersByTimeAsync(2_000 + 4_000 + 8_000);
    await settlesAtOnce(assertion);
    expect(fake.submitCalls()).toBe(4);
    expect(fake.applyLocalOpCount()).toBe(0);
    expect(fake.invalidateCount()).toBe(0);
  });

  // Nothing went out, but the socket is gone, and this stand-in cannot read the trip anew
  it("says nothing was saved when a closing socket cannot be replaced", async () => {
    const fake = makeFakeContext([new WanderlogError("not open", "ws_not_open")]);
    await settlesAtOnce(
      expect(submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops))).rejects.toMatchObject({
        code: "not_saved",
      }),
    );
    expect(fake.submitCalls()).toBe(1);
  });

  it.each(["empty_op"])(
    "preserves the cache after confirmed non-application error %s",
    async (code) => {
      const fake = makeFakeContext([new WanderlogError("rejected", code)]);
      await settlesAtOnce(
        expect(submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops))).rejects.toMatchObject({
          code,
        }),
      );
      expect(fake.submitCalls()).toBe(1);
      expect(fake.invalidateCount()).toBe(0);
    },
  );

  // The live service has applied ops it reported as rejected, so a rejection proves nothing
  it("neither retries nor trusts the cache after a rejected op", async () => {
    const fake = makeFakeContext([new WanderlogError("rejected", "ws_op_rejected")]);
    await settlesAtOnce(
      expect(submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops))).rejects.toMatchObject({
        code: "ws_op_rejected",
      }),
    );
    expect(fake.submitCalls()).toBe(1);
    expect(fake.invalidateCount()).toBe(1);
    expect(fake.applyLocalOpCount()).toBe(0);
  });

  it("invalidates after an ambiguous non-rate-limit error", async () => {
    const fake = makeFakeContext([new WanderlogError("Submit op timeout", "submit_timeout")]);
    await settlesAtOnce(
      expect(submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops))).rejects.toMatchObject({
        code: "submit_timeout",
      }),
    );
    expect(fake.submitCalls()).toBe(1);
    expect(fake.invalidateCount()).toBe(1);
  });
});

describe("submitOp backoff and failure classification", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits 2, then 4, then 8 seconds between attempts", async () => {
    const fake = makeFakeContext([rateLimitError(), rateLimitError(), rateLimitError(), null]);
    const promise = submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops));
    for (const [attempts, delay] of [
      [1, 2_000],
      [2, 4_000],
      [3, 8_000],
    ] as const) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(fake.submitCalls()).toBe(attempts);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.submitCalls()).toBe(attempts + 1);
    }
    await settlesAtOnce(promise);
    expect(fake.applyLocalOpCount()).toBe(1);
  });

  // Only our own errors say the op never landed; a foreign one with the same code proves nothing
  it.each(["rate_limited", "ws_not_open", "ws_op_rejected", "empty_op"])(
    "neither retries nor trusts the cache after a foreign error coded %s",
    async (code) => {
      const fake = makeFakeContext([Object.assign(new Error("foreign"), { code })]);
      await settlesAtOnce(
        expect(submitOp(fake.ctx, "tripA", (_entry, submit) => submit(ops))).rejects.toThrow(
          "foreign",
        ),
      );
      expect(fake.submitCalls()).toBe(1);
      expect(fake.invalidateCount()).toBe(1);
      expect(fake.applyLocalOpCount()).toBe(0);
    },
  );
});

describe("ShareDBClient bare {code, message} rejection frames", () => {
  const config = {
    cookieHeader: "connect.sid=test",
    baseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
    userAgent: "test",
  };

  function clientWithPendingOp(): {
    client: ShareDBClient;
    pending: Promise<void>;
  } {
    const client = new ShareDBClient(config, "tripA");
    const internals = client as unknown as {
      handshakeComplete: boolean;
      pendingOps: Map<
        number,
        { resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
      >;
      handleFrame: (
        frame: Record<string, unknown>,
        handshakeTimeout: NodeJS.Timeout,
        connectResolve: () => void,
        connectReject: (err: Error) => void,
      ) => void;
    };
    internals.handshakeComplete = true;
    const pending = new Promise<void>((resolve, reject) => {
      internals.pendingOps.set(1, {
        resolve,
        reject,
        timer: setTimeout(() => undefined, 60_000),
      });
    });
    return { client, pending };
  }

  function deliverFrame(client: ShareDBClient, frame: Record<string, unknown>) {
    (
      client as unknown as {
        handleFrame: (
          frame: Record<string, unknown>,
          handshakeTimeout: NodeJS.Timeout,
          connectResolve: () => void,
          connectReject: (err: Error) => void,
        ) => void;
      }
    ).handleFrame(
      frame,
      setTimeout(() => undefined, 60_000),
      () => undefined,
      () => undefined,
    );
  }

  it("maps code 4001 to a rate_limited error on pending ops", async () => {
    const { client, pending } = clientWithPendingOp();
    deliverFrame(client, {
      code: 4001,
      message: "Too many requests; please try again later",
    });
    await expect(pending).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("maps other bare codes to ws_rejected", async () => {
    const { client, pending } = clientWithPendingOp();
    deliverFrame(client, { code: 4999, message: "nope" });
    await expect(pending).rejects.toMatchObject({ code: "ws_rejected" });
  });

  it("maps a targeted op error to ws_op_rejected", async () => {
    const { client, pending } = clientWithPendingOp();
    deliverFrame(client, { error: "bad path", seq: 1 });
    await expect(pending).rejects.toMatchObject({ code: "ws_op_rejected" });
  });

  it("keeps an unscoped op error ambiguous", async () => {
    const { client, pending } = clientWithPendingOp();
    deliverFrame(client, { error: "unknown failure" });
    await expect(pending).rejects.toMatchObject({ code: "ws_error" });
  });

  it("does not treat op acks (which carry `a`) as rejections", async () => {
    const { client, pending } = clientWithPendingOp();
    const internals = client as unknown as { sessionId?: string };
    internals.sessionId = "session-1";
    deliverFrame(client, {
      a: "op",
      src: "session-1",
      seq: 1,
      v: 7,
      c: "TripPlans",
      d: "tripA",
    });
    await expect(pending).resolves.toBeUndefined();
    expect(client.version).toBe(8);
  });
});
