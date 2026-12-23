import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settlesAtOnce } from "../support/settles-at-once.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("settlesAtOnce", () => {
  it("throws on a promise that is still pending, without letting time pass", async () => {
    const later = new Promise((resolve) => setTimeout(resolve, 1));

    await expect(settlesAtOnce(later)).rejects.toThrow("promise still pending");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("returns what a resolved promise holds", async () => {
    await expect(settlesAtOnce(Promise.resolve("value"))).resolves.toBe("value");
  });

  it("rejects as a rejected promise does", async () => {
    const error = new Error("refused");

    await expect(settlesAtOnce(Promise.reject(error))).rejects.toBe(error);
  });

  it("runs what is already due before judging", async () => {
    const due = new Promise((resolve) => setTimeout(resolve, 0, "due"));

    await expect(settlesAtOnce(due)).resolves.toBe("due");
  });
});
