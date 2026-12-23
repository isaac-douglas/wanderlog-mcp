import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBack } from "../support/read-back.ts";

describe("readBack", () => {
  let log: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    log = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void log.push(line));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const lagging = (behind: number) => {
    let reads = 0;
    return () => Promise.resolve(++reads > behind ? "written" : "old");
  };
  const written = (value: string) => {
    expect(value).toBe("written");
  };

  it.each([
    [0, 1],
    [4, 5],
  ])(
    "returns what matched after %i stale reads, saying how many it took",
    async (behind, tries) => {
      const result = readBack(lagging(behind), written);
      await vi.runAllTimersAsync();

      await expect(result).resolves.toBe("written");
      expect(log).toEqual([expect.stringContaining(`read-back ok: ${String(tries)} tries`)]);
    },
  );

  it("gives up with the last failure on a write that never lands", async () => {
    const read = vi.fn(lagging(Infinity));
    const result = expect(readBack(read, written)).rejects.toThrow("written");
    await vi.runAllTimersAsync();

    await result;
    expect(read).toHaveBeenCalledTimes(5);
    expect(log).toEqual([expect.stringContaining("read-back never matched: 5 tries")]);
  });
});
