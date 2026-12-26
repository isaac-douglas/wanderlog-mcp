import { describe, expect, it, vi } from "vitest";
import { deletedToo } from "../../src/tools/deleted-too.js";
import { replay } from "../../src/tools/write-check.js";
import type { Section, TripPlan } from "../../src/types.ts";

const list = (blocks?: unknown[]) =>
  ({
    id: 1,
    heading: "Food",
    mode: "placeList",
    type: "normal",
    ...(blocks && { blocks }),
  }) as unknown as Section;
const trip = (section: Section) => ({ itinerary: { sections: [section] } }) as unknown as TripPlan;
const note = (id: number, words: string) => ({
  id,
  type: "note",
  text: { ops: [{ insert: `${words}\n` }] },
});
const checklist = (id: number, title?: string) => ({
  id,
  type: "checklist",
  items: [],
  ...(title === undefined ? {} : { title }),
});

describe("deletedToo", () => {
  it("says nothing where nothing was added, or nothing can be told", () => {
    const was = list([note(1, "a")]);

    expect(deletedToo(was, trip(list([note(1, "a")])))).toBe("");
    expect(deletedToo(was, undefined)).toBe("");
    expect(deletedToo(was, trip({ ...list([note(2, "b")]), id: 2 }))).toBe("");
    expect(deletedToo(list(), trip(list()))).toBe("");
  });

  it("names everything added to what arrived without blocks", () => {
    const added = [checklist(2, " To\ndo "), checklist(3), note(4, "Go\nearly")];

    expect(deletedToo(list(), trip(list(added)))).toBe(
      ' Someone added checklist "To do", a checklist and a note "Go early" to section "Food" at the same moment, so they were deleted too.',
    );
  });

  it("says both what was added and what was changed", () => {
    expect(deletedToo(list([note(1, "a")]), trip(list([note(1, "b"), note(2, "c")])))).toBe(
      ' Someone added a note "c" to section "Food" at the same moment, so it was deleted too. Someone changed a note "b" in section "Food" at the same moment, so the change was deleted too.',
    );
  });
});

describe("replay of the log ahead of a write", () => {
  const before = trip(list([]));

  it("applies each entry's ops, passing over one without", () => {
    const op = { p: ["itinerary", "sections", 0, "heading"], od: "Food", oi: "Wine" };
    const after = replay(before, [
      { v: 1, src: "a", seq: 1 },
      { v: 2, src: "a", seq: 2, op: [op] },
    ]);

    expect(after?.itinerary.sections[0]?.heading).toBe("Wine");
  });

  it("gives nothing where they do not apply", () => {
    const op = { p: ["itinerary", "sections", 9, "blocks", 0], ld: {} };

    expect(replay(before, [{ v: 1, src: "a", seq: 1, op: [op] }])).toBeUndefined();
  });
});

describe("deletedToo after a done delete", () => {
  it("leaves the sentence out, and logs, rather than fail", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(deletedToo(list([]), {} as TripPlan)).toBe("");
    expect(log.mock.calls).toEqual([["[wanderdog] could not tell what else a delete took"]]);
    log.mockRestore();
  });

  it("says nothing of what is still in the trip", () => {
    const now = trip(list([note(1, "moved"), note(2, "gone")]));
    const after = trip({ ...list([note(1, "moved")]), id: 2 });

    expect(deletedToo(list([]), now, after)).toContain('added a note "gone" to');
    expect(deletedToo(list([note(1, "was")]), trip(list([note(1, "moved")])), after)).toBe("");
  });

  it("calls a note without words blank", () => {
    expect(deletedToo(list([]), trip(list([note(1, " ")])))).toContain("added a blank note to");
  });
});
