import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { WanderlogAuthError, WanderlogError, WanderlogNetworkError } from "../../src/errors.ts";
import { requireAuth } from "../../src/server.ts";

const successResponse = {
  content: [{ type: "text" as const, text: "ok" }],
};

function createContext(getUser: ReturnType<typeof vi.fn>, authenticated = false): AppContext {
  return {
    authenticated,
    rest: { getUser } as unknown as AppContext["rest"],
  } as AppContext;
}

describe("requireAuth", () => {
  it("does not probe again after startup authentication succeeds", async () => {
    const getUser = vi.fn();
    const handler = vi.fn().mockResolvedValue(successResponse);
    const guarded = requireAuth(createContext(getUser, true), handler);

    await expect(guarded({})).resolves.toEqual(successResponse);
    expect(getUser).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledOnce();
  });

  it("recovers a valid session after the startup probe failed", async () => {
    const getUser = vi.fn().mockResolvedValue({ id: 42, username: "traveler" });
    const ctx = createContext(getUser);
    const handler = vi.fn().mockResolvedValue(successResponse);
    const guarded = requireAuth(ctx, handler);

    await expect(guarded({})).resolves.toEqual(successResponse);
    expect(getUser).toHaveBeenCalledOnce();
    expect(ctx.authenticated).toBe(true);
    expect(ctx.userId).toBe(42);
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "the login is refused",
      new WanderlogAuthError("secret transport detail"),
      "Wanderlog did not accept the sign-in cookie, so nothing was done. In your browser, sign in to wanderlog.com, press F12, open Application (Storage in Firefox) → Cookies → https://wanderlog.com and copy the value of connect.sid. Paste it as WANDERLOG_COOKIE in the settings of Claude (or your MCP app). Then restart Claude (or your MCP app).",
    ],
    [
      "Wanderlog is unreachable",
      new WanderlogNetworkError("Request to GET /api/user failed (ECONNRESET)"),
      "Could not reach Wanderlog, so nothing was done. Request to GET /api/user failed (ECONNRESET). Retry the same tool call in a moment.",
    ],
    [
      "Wanderlog has a server error",
      new WanderlogError("Wanderlog server error 503 on /api/user", "upstream_error"),
      "Could not reach Wanderlog, so nothing was done. Wanderlog server error 503 on /api/user. Retry the same tool call in a moment.",
    ],
    [
      "Wanderlog answers something else",
      new WanderlogError("Unexpected response 429 on GET /api/user", "unexpected_status"),
      "Could not check the sign-in with Wanderlog, so nothing was done. Unexpected response 429 on GET /api/user. Retry the same tool call in a moment.",
    ],
    [
      "something unexpected is thrown",
      new Error("secret transport detail"),
      "Could not check the sign-in with Wanderlog, so nothing was done. Retry the same tool call in a moment.",
    ],
  ])("says so when %s", async (_case, failure, text) => {
    const handler = vi.fn().mockResolvedValue(successResponse);
    const guarded = requireAuth(createContext(vi.fn().mockRejectedValue(failure)), handler);

    await expect(guarded({})).resolves.toEqual({
      content: [{ type: "text", text }],
      isError: true,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("shares one in-flight retry across concurrent tool calls", async () => {
    let resolveUser: ((user: { id: number; username: string }) => void) | undefined;
    const getUser = vi.fn(
      () =>
        new Promise<{ id: number; username: string }>((resolve) => {
          resolveUser = resolve;
        }),
    );
    const ctx = createContext(getUser);
    const firstHandler = vi.fn().mockResolvedValue(successResponse);
    const secondHandler = vi.fn().mockResolvedValue(successResponse);

    const firstCall = requireAuth(ctx, firstHandler)({});
    const secondCall = requireAuth(ctx, secondHandler)({});

    expect(getUser).toHaveBeenCalledOnce();
    resolveUser?.({ id: 7, username: "traveler" });
    await expect(Promise.all([firstCall, secondCall])).resolves.toEqual([
      successResponse,
      successResponse,
    ]);
    expect(firstHandler).toHaveBeenCalledOnce();
    expect(secondHandler).toHaveBeenCalledOnce();
  });

  it("tries again on the next call after a failure, and remembers only success", async () => {
    const getUser = vi
      .fn()
      .mockRejectedValueOnce(new WanderlogNetworkError("down"))
      .mockRejectedValueOnce(new WanderlogAuthError())
      .mockResolvedValue({ id: 3, username: "traveler" });
    const handler = vi.fn().mockResolvedValue(successResponse);
    const guarded = requireAuth(createContext(getUser), handler);

    await guarded({});
    await guarded({});
    expect(handler).not.toHaveBeenCalled();

    await expect(guarded({})).resolves.toEqual(successResponse);
    await expect(guarded({})).resolves.toEqual(successResponse);
    expect(getUser).toHaveBeenCalledTimes(3);
  });

  it("checks again once the login is found to have expired", async () => {
    const getUser = vi.fn().mockRejectedValue(new WanderlogAuthError());
    const ctx = createContext(getUser, true);
    const handler = vi.fn().mockResolvedValue(successResponse);
    Object.assign(ctx.rest, { sessionExpired: true });

    await expect(requireAuth(ctx, handler)({})).resolves.toMatchObject({ isError: true });
    expect(handler).not.toHaveBeenCalled();
  });
});
