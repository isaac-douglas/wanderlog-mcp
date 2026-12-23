import { describe, expect, it } from "vitest";
import { WanderlogError, WanderlogNotFoundError } from "../../src/errors.ts";
import { errorResult, runTool, textResult } from "../../src/tools/tool-result.ts";

describe("textResult", () => {
  it("wraps the text as a success, without an isError key", () => {
    expect(textResult("done")).toStrictEqual({ content: [{ type: "text", text: "done" }] });
  });
});

describe("errorResult", () => {
  it("wraps the text and flags it as an error", () => {
    expect(errorResult("nope")).toStrictEqual({
      content: [{ type: "text", text: "nope" }],
      isError: true,
    });
  });
});

describe("runTool", () => {
  // Thrown rather than rejected with, as not every case is an Error
  const thrown = (err: unknown) =>
    runTool(
      () =>
        new Promise<never>(() => {
          throw err;
        }),
    );

  it("returns the body's own result untouched", async () => {
    const result = errorResult("ambiguous");
    await expect(runTool(() => Promise.resolve(result))).resolves.toBe(result);
  });

  it("renders a WanderlogError with its hint and next steps", async () => {
    const err = new WanderlogError("Broke", "x", { hint: "Try again.", followUps: ["Retry."] });
    await expect(thrown(err)).resolves.toStrictEqual(
      errorResult("Broke\n\nTry again.\n\nNext steps:\n• Retry."),
    );
  });

  it("treats WanderlogError subclasses the same way", async () => {
    const err = new WanderlogNotFoundError("Widget", "7");
    await expect(thrown(err)).resolves.toStrictEqual(errorResult("Widget '7' not found"));
  });

  it("labels any other error as unexpected", async () => {
    await expect(thrown(new TypeError("boom"))).resolves.toStrictEqual(
      errorResult("Unexpected error: boom"),
    );
  });

  it("reports a thrown non-Error value without its contents", async () => {
    await expect(thrown("boom")).resolves.toStrictEqual(errorResult("Unexpected error: undefined"));
  });

  it("catches a body that throws before returning a promise", async () => {
    const body = (): never => {
      throw new Error("sync");
    };
    await expect(runTool(body)).resolves.toStrictEqual(errorResult("Unexpected error: sync"));
  });
});
