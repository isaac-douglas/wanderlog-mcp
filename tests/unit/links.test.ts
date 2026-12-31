import { describe, expect, it } from "vitest";
import { absoluteUrl } from "../../src/links.ts";
import { deltaToMarkdown } from "../../src/rich-text.ts";

describe("absoluteUrl", () => {
  it("completes a link on Wanderlog's own site", () => {
    expect(absoluteUrl("/hotels/details/400627/x?a=1")).toBe(
      "https://wanderlog.com/hotels/details/400627/x?a=1",
    );
  });

  it("completes a link that only lacks its scheme", () => {
    expect(absoluteUrl("//cdn.example.com/a.jpg")).toBe("https://cdn.example.com/a.jpg");
  });

  it("leaves a whole link, an empty one and another scheme as they are", () => {
    for (const url of ["https://a.example/x", "http://a.example", "mailto:a@b.example", ""]) {
      expect(absoluteUrl(url)).toBe(url);
    }
  });
});

describe("a relative link in a note", () => {
  it("is printed whole", () => {
    const note = { ops: [{ insert: "here", attributes: { link: "/view/abc" } }, { insert: "\n" }] };

    expect(deltaToMarkdown(note)).toBe("[here](https://wanderlog.com/view/abc)\n");
  });
});
