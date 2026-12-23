import json0 from "ot-json0";
import richText from "rich-text";
import { describe, expect, it } from "vitest";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { WanderlogError } from "../../src/errors.ts";
import { queenstownTrip } from "../fixtures/queenstown-trip.ts";
import { mixedBlocksTrip } from "../fixtures/mixed-blocks-trip.ts";
import type { PlaceBlock, Section, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";

function fresh(trip: TripPlan): TripPlan {
  return structuredClone(trip);
}

describe("applyOp – list insert (li)", () => {
  it("inserts a new place block as the first block of 'Places to visit'", () => {
    const doc = fresh(queenstownTrip);
    const newBlock: PlaceBlock = {
      id: 999,
      type: "place",
      place: {
        name: "Skyline Queenstown",
        place_id: "ChIJ_skyline",
      },
    };
    const ops: Json0Op[] = [{ p: ["itinerary", "sections", 2, "blocks", 0], li: newBlock }];
    const next = applyOp(doc, ops);
    const placesSection = must(next.itinerary.sections[2]);
    expect(placesSection.blocks).toHaveLength(2);
    expect(placesSection.blocks[0]).toEqual(newBlock);
    // existing block was preserved at index 1
    expect((placesSection.blocks[1] as PlaceBlock).place.name).toBe("Queenstown Gardens");
  });

  it("inserts a brand-new section at sections[1] and shifts subsequent sections right", () => {
    const doc = fresh(queenstownTrip);
    const originalSection1Id = must(doc.itinerary.sections[1]).id;
    const originalSection2Id = must(doc.itinerary.sections[2]).id;

    const newSection: Section = {
      id: 12345,
      type: "hotels",
      mode: "placeList",
      heading: "Hotels and lodging",
      date: null,
      blocks: [],
    };

    const ops: Json0Op[] = [{ p: ["itinerary", "sections", 1], li: newSection }];
    const next = applyOp(doc, ops);

    expect(next.itinerary.sections).toHaveLength(queenstownTrip.itinerary.sections.length + 1);
    expect(must(next.itinerary.sections[1]).id).toBe(12345);
    expect(must(next.itinerary.sections[2]).id).toBe(originalSection1Id);
    expect(must(next.itinerary.sections[3]).id).toBe(originalSection2Id);
  });
});

describe("applyOp – list delete (ld)", () => {
  it("removes a block and leaves neighbors intact", () => {
    const doc = fresh(mixedBlocksTrip);
    const daySection = must(doc.itinerary.sections[4]);
    expect(daySection.blocks).toHaveLength(2);
    const placeBlock = must(daySection.blocks[0]);

    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 4, "blocks", 0],
        ld: placeBlock,
      },
    ];
    const next = applyOp(doc, ops);
    const updatedSection = must(next.itinerary.sections[4]);
    expect(updatedSection.blocks).toHaveLength(1);
    expect(must(updatedSection.blocks[0]).type).toBe("note");
  });

  it("ld + li together replaces an element in place", () => {
    const doc = fresh(queenstownTrip);
    const original = must(doc.itinerary.sections[2]?.blocks[0]);
    const replacement: PlaceBlock = {
      id: 555,
      type: "place",
      place: { name: "Lake Wakatipu", place_id: "ChIJ_lake" },
    };
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 2, "blocks", 0],
        ld: original,
        li: replacement,
      },
    ];
    const next = applyOp(doc, ops);
    expect(must(next.itinerary.sections[2]).blocks).toHaveLength(1);
    expect(must(next.itinerary.sections[2]).blocks[0]).toEqual(replacement);
  });

  it("ld with mismatched value throws ot_path_invalid", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 2, "blocks", 0],
        ld: { id: 1, type: "place", place: { name: "wrong", place_id: "x" } },
      },
    ];
    expect(() => applyOp(doc, ops)).toThrow(WanderlogError);
    try {
      applyOp(doc, ops);
    } catch (err) {
      expect((err as WanderlogError).code).toBe("ot_path_invalid");
    }
  });

  it("ld with reordered properties succeeds using isDeepStrictEqual", () => {
    const doc = fresh(queenstownTrip);
    const ldReordered = {
      type: "place",
      id: 321690565,
      place: {
        place_id: "ChIJrwm7l7Tj1KkRtwIpvNpNEQs",
        geometry: { location: { lng: 168.6607345, lat: -45.0371873 } },
        types: ["park"],
        name: "Queenstown Gardens",
        formatted_address: "Unnamed Road, 9300, New Zealand",
        rating: 4.8,
        user_ratings_total: 1566,
      },
    };
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 2, "blocks", 0],
        ld: ldReordered,
      },
    ];
    const next = applyOp(doc, ops);
    expect(must(next.itinerary.sections[2]).blocks).toHaveLength(0);
  });
});

describe("applyOp – object insert (oi)", () => {
  it("sets hotel.checkIn on an existing block", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 1, "blocks", 0, "hotel", "checkIn"],
        oi: "2026-05-04",
      },
    ];
    const next = applyOp(doc, ops);
    const hotelBlock = must(next.itinerary.sections[1]).blocks[0] as PlaceBlock;
    expect(hotelBlock.hotel?.checkIn).toBe("2026-05-04");
  });

  it("adds a brand-new field via oi", () => {
    const doc = fresh(queenstownTrip);
    const placeBlock = must(doc.itinerary.sections[2]).blocks[0] as PlaceBlock;
    expect(placeBlock.startTime).toBeUndefined();

    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 2, "blocks", 0, "startTime"],
        oi: "10:00",
      },
    ];
    const next = applyOp(doc, ops);
    const updated = must(next.itinerary.sections[2]).blocks[0] as PlaceBlock;
    expect(updated.startTime).toBe("10:00");
  });
});

describe("applyOp – object delete (od)", () => {
  it("removes a field from an object", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 1, "blocks", 0, "hotel", "checkIn"],
        od: "2026-05-03",
      },
    ];
    const next = applyOp(doc, ops);
    const hotelBlock = must(next.itinerary.sections[1]).blocks[0] as PlaceBlock;
    expect(hotelBlock.hotel).toBeDefined();
    expect("checkIn" in (hotelBlock.hotel as object)).toBe(false);
  });

  it("od + oi replaces a value (object replace)", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 1, "blocks", 0, "hotel", "checkOut"],
        od: "2026-05-06",
        oi: "2026-05-07",
      },
    ];
    const next = applyOp(doc, ops);
    const hotelBlock = must(next.itinerary.sections[1]).blocks[0] as PlaceBlock;
    expect(hotelBlock.hotel?.checkOut).toBe("2026-05-07");
  });
});

describe("applyOp – list move (lm)", () => {
  it("reorders two blocks within the same parent array", () => {
    const doc = fresh(mixedBlocksTrip);
    const daySection = must(doc.itinerary.sections[4]);
    const before = daySection.blocks.map((b) => b.id);
    expect(before).toEqual([10001, 10002]);

    const ops: Json0Op[] = [{ p: ["itinerary", "sections", 4, "blocks", 0], lm: 1 }];
    const next = applyOp(doc, ops);
    const after = must(next.itinerary.sections[4]).blocks.map((b) => b.id);
    expect(after).toEqual([10002, 10001]);
  });
});

describe("applyOp – replace (r)", () => {
  it("replaces the trip title", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [{ p: ["title"], r: "Queenstown Long Weekend" }];
    const next = applyOp(doc, ops);
    expect(next.title).toBe("Queenstown Long Weekend");
  });

  it("replaces a whole subtree (block.place)", () => {
    const doc = fresh(queenstownTrip);
    const newPlace = {
      name: "Lake Hayes",
      place_id: "ChIJ_hayes",
      rating: 4.9,
    };
    const ops: Json0Op[] = [{ p: ["itinerary", "sections", 2, "blocks", 0, "place"], r: newPlace }];
    const next = applyOp(doc, ops);
    const updated = must(next.itinerary.sections[2]).blocks[0] as PlaceBlock;
    expect(updated.place).toEqual(newPlace);
  });
});

describe("applyOp – numeric add (na)", () => {
  it("increments placeCount", () => {
    const doc = fresh(queenstownTrip);
    const before = doc.placeCount;
    const ops: Json0Op[] = [{ p: ["placeCount"], na: 3 }];
    const next = applyOp(doc, ops);
    expect(next.placeCount).toBe(before + 3);
  });

  it("supports negative na", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [{ p: ["placeCount"], na: -1 }];
    const next = applyOp(doc, ops);
    expect(next.placeCount).toBe(queenstownTrip.placeCount - 1);
  });
});

describe("applyOp – string insert/delete (si/sd)", () => {
  it("si inserts characters into the title", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [{ p: ["title", 8], si: "lovely " }];
    const next = applyOp(doc, ops);
    expect(next.title).toBe("Trip to lovely Queenstown");
  });

  it("sd removes characters from the title", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      { p: ["title"], r: "Trip to wonderful Queenstown" },
      { p: ["title", 8], sd: "wonderful " },
    ];
    const next = applyOp(doc, ops);
    expect(next.title).toBe("Trip to Queenstown");
  });

  it("sd verification fails when substring does not match", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [{ p: ["title", 0], sd: "Voyage" }];
    expect(() => applyOp(doc, ops)).toThrow(WanderlogError);
  });

  it("si on a deeply-nested string field", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 2, "blocks", 0, "place", "name", 0],
        si: "Beautiful ",
      },
    ];
    const next = applyOp(doc, ops);
    const updated = must(next.itinerary.sections[2]).blocks[0] as PlaceBlock;
    expect(updated.place.name).toBe("Beautiful Queenstown Gardens");
  });
});

describe("applyOp – multiple ops in one call", () => {
  it("applies ops in order", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      { p: ["title"], r: "Adventure" },
      { p: ["title", 9], si: " in NZ" },
      { p: ["placeCount"], na: 5 },
      {
        p: ["itinerary", "sections", 2, "blocks", 0, "startTime"],
        oi: "09:00",
      },
    ];
    const next = applyOp(doc, ops);
    expect(next.title).toBe("Adventure in NZ");
    expect(next.placeCount).toBe(queenstownTrip.placeCount + 5);
    const block = must(next.itinerary.sections[2]).blocks[0] as PlaceBlock;
    expect(block.startTime).toBe("09:00");
  });
});

describe("applyOp – invalid path", () => {
  it("throws WanderlogError with code ot_path_invalid when parent missing", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 99, "blocks", 0],
        li: { id: 1, type: "place" },
      },
    ];
    expect(() => applyOp(doc, ops)).toThrow(WanderlogError);
    try {
      applyOp(doc, ops);
    } catch (err) {
      expect(err).toBeInstanceOf(WanderlogError);
      expect((err as WanderlogError).code).toBe("ot_path_invalid");
      expect((err as WanderlogError).message).toContain("99");
    }
  });

  it("throws when an object key is missing for an od op", () => {
    const doc = fresh(queenstownTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 0, "blocks", 0, "nope"],
        od: "value",
      },
    ];
    expect(() => applyOp(doc, ops)).toThrow(WanderlogError);
  });

  it("throws ot_path_invalid for an empty path", () => {
    const doc = fresh(queenstownTrip);
    expect(() => applyOp(doc, [{ p: [], r: {} }])).toThrow(WanderlogError);
  });
});

describe("applyOp – immutability", () => {
  it("does not mutate the input document", () => {
    const doc = fresh(queenstownTrip);
    const snapshot = JSON.stringify(doc);

    const ops: Json0Op[] = [
      { p: ["title"], r: "Mutated" },
      {
        p: ["itinerary", "sections", 2, "blocks", 0],
        li: { id: 999, type: "place", place: { name: "x", place_id: "y" } },
      },
      { p: ["placeCount"], na: 10 },
      {
        p: ["itinerary", "sections", 1, "blocks", 0, "hotel", "checkIn"],
        oi: "1999-01-01",
      },
    ];
    const next = applyOp(doc, ops);

    expect(JSON.stringify(doc)).toBe(snapshot);
    expect(next).not.toBe(doc);
    expect(next.title).toBe("Mutated");
    expect(next.itinerary.sections).not.toBe(doc.itinerary.sections);
  });

  it("returned doc is independent — mutating it does not affect input", () => {
    const doc = fresh(queenstownTrip);
    const next = applyOp(doc, [{ p: ["title"], r: "X" }]);
    next.title = "Y";
    expect(doc.title).toBe(queenstownTrip.title);
  });
});

const asDoc = (value: unknown) => value as TripPlan;

describe("applyOp – exact results", () => {
  const delta = (insert: string) => ({ ops: [{ insert }] });

  it.each<[string, unknown, unknown[], unknown]>([
    ["li appends at the end", { a: [1] }, [{ p: ["a", 1], li: 2 }], { a: [1, 2] }],
    ["li of null", { a: [1] }, [{ p: ["a", 0], li: null }], { a: [null, 1] }],
    ["ld removes the last element", { a: [1, 2] }, [{ p: ["a", 1], ld: 2 }], { a: [1] }],
    ["ld null skips verification", { a: [1, 2] }, [{ p: ["a", 0], ld: null }], { a: [2] }],
    ["ld + li replaces", { a: [1, 2, 3] }, [{ p: ["a", 1], ld: 2, li: 9 }], { a: [1, 9, 3] }],
    ["lm to the start", { a: [1, 2, 3] }, [{ p: ["a", 2], lm: 0 }], { a: [3, 1, 2] }],
    ["lm to the end", { a: [1, 2, 3] }, [{ p: ["a", 0], lm: 2 }], { a: [2, 3, 1] }],
    ["oi adds a key", { a: {} }, [{ p: ["a", "b"], oi: 0 }], { a: { b: 0 } }],
    ["od removes only that key", { a: 1, b: 2 }, [{ p: ["a"], od: 1 }], { b: 2 }],
    ["od + oi replaces", { a: 1 }, [{ p: ["a"], od: 1, oi: null }], { a: null }],
    ["r on an array element", { a: [1, 2] }, [{ p: ["a", 0], r: 7 }], { a: [7, 2] }],
    ["r on the last element", { a: [1, 2] }, [{ p: ["a", 1], r: 7 }], { a: [1, 7] }],
    ["na on an object key", { n: 1 }, [{ p: ["n"], na: 0 }], { n: 1 }],
    ["na on an array element", { a: [1, 5] }, [{ p: ["a", 1], na: -2 }], { a: [1, 3] }],
    [
      "si into an array element",
      { a: ["x", "ad"] },
      [{ p: ["a", 1, 1], si: "bc" }],
      {
        a: ["x", "abcd"],
      },
    ],
    ["sd from an array element", { a: ["abcd"] }, [{ p: ["a", 0, 1], sd: "bc" }], { a: ["ad"] }],
    ["sd then si in one op", { s: "abcd" }, [{ p: ["s", 1], sd: "bc", si: "XY" }], { s: "aXYd" }],
    [
      "traversal through nested arrays",
      { a: [[{ b: 1 }]] },
      [{ p: ["a", 0, 0, "b"], od: 1, oi: 2 }],
      { a: [[{ b: 2 }]] },
    ],
    [
      "rich-text on an object field",
      { text: delta("b\n") },
      [{ p: ["text"], t: "rich-text", o: [{ insert: "a" }] }],
      { text: delta("ab\n") },
    ],
    [
      "rich-text on an array element",
      { a: [delta("b")] },
      [{ p: ["a", 0], t: "rich-text", o: [{ insert: "a" }] }],
      { a: [delta("ab")] },
    ],
    [
      "rich-text creates a missing field",
      {},
      [{ p: ["text"], t: "rich-text", o: [{ insert: "a" }] }],
      { text: delta("a") },
    ],
    ...[null, "plain", 5, { other: 1 }, { ops: "nope" }].map(
      (target): [string, unknown, unknown[], unknown] => [
        `rich-text over ${JSON.stringify(target)} starts from an empty document`,
        { text: target },
        [{ p: ["text"], t: "rich-text", o: [{ retain: 1 }, { insert: "a" }] }],
        { text: delta("a") },
      ],
    ),
    [
      "rich-text with a non-array payload changes nothing",
      { text: delta("b") },
      [{ p: ["text"], t: "rich-text", o: "junk" }],
      { text: delta("b") },
    ],
    [
      "rich-text with a non-array payload creates no field",
      {},
      [{ p: ["text"], t: "rich-text", o: null }],
      {},
    ],
    ["od beside an undefined oi deletes", { a: 1 }, [{ p: ["a"], od: 1, oi: undefined }], {}],
    [
      "an unknown subtype changes nothing",
      { text: delta("b") },
      [{ p: ["text"], t: "text0", o: [{ insert: "a" }] }],
      { text: delta("b") },
    ],
    ["an undefined subtype is not a subtype op", { a: 1 }, [{ p: ["a"], t: undefined, od: 1 }], {}],
    [
      "undefined na, si and sd fields are ignored",
      { a: [1] },
      [{ p: ["a", 0], na: undefined, li: 0 }],
      { a: [0, 1] },
    ],
    [
      "an undefined sd beside si",
      { s: "a" },
      [{ p: ["s", 1], si: "b", sd: undefined }],
      {
        s: "ab",
      },
    ],
    [
      "an undefined si beside sd",
      { s: "ab" },
      [{ p: ["s", 1], sd: "b", si: undefined }],
      {
        s: "a",
      },
    ],
    [
      "undefined list fields beside oi",
      {},
      [{ p: ["a"], oi: 1, ld: undefined, li: undefined, lm: undefined, od: undefined }],
      { a: 1 },
    ],
    [
      "undefined object fields beside li",
      { a: [] },
      [{ p: ["a", 0], li: 1, oi: undefined, od: undefined }],
      { a: [1] },
    ],
  ])("%s", (_name, doc, ops, expected) => {
    expect(applyOp(asDoc(doc), ops as Json0Op[])).toStrictEqual(expected);
  });
});

describe("applyOp – rejected ops", () => {
  const doc = { a: [1, 2], o: { s: "abc" }, n: 1, z: null };

  it.each<[unknown[], string]>([
    [[{ p: [], r: 1 }], "whole-document replacement at empty path is not supported"],
    [[{ p: [], oi: 1 }], "op path must not be empty"],
    [[{ p: ["a", "0", "x"], oi: 1 }], "expected numeric index at position 1, got string"],
    [[{ p: ["a", -1, "x"], oi: 1 }], "array index -1 out of bounds at position 1"],
    [[{ p: ["a", 2, "x"], oi: 1 }], "array index 2 out of bounds at position 1"],
    [[{ p: ["o", 0, "x"], oi: 1 }], "expected string key at position 1, got number"],
    [[{ p: ["o", "q", "x"], oi: 1 }], 'key "q" missing on parent object at position 1'],
    [[{ p: ["n", "x", "y"], oi: 1 }], "cannot traverse into non-container at position 1"],
    [[{ p: ["z", "x", "y"], oi: 1 }], "cannot traverse into non-container at position 1"],
    [[{ p: ["n", "x"], oi: 1 }], "parent of target is not an object or array"],
    [[{ p: ["a", "0"], r: 1 }], "expected numeric index for replace on array"],
    [[{ p: ["a", -1], r: 1 }], "array index -1 out of bounds for replace"],
    [[{ p: ["a", 2], r: 1 }], "array index 2 out of bounds for replace"],
    [[{ p: ["o", 0], r: 1 }], "expected string key for replace on object"],
    [[{ p: ["a", "0"], na: 1 }], "expected numeric index for na on array"],
    [[{ p: ["o", 0], na: 1 }], "expected string key for na on object"],
    [[{ p: ["o", "s"], na: 1 }], "na target is not a number (got string)"],
    [[{ p: ["o", "s"], si: "x" }], "string op requires numeric index as final path element"],
    [[{ p: [0], sd: "x" }], "string op path must contain at least the string key and an index"],
    [[{ p: ["a", "0", 0], si: "x" }], "expected numeric index for string container in array"],
    [[{ p: ["o", 0, 0], si: "x" }], "expected string key for string container in object"],
    [[{ p: ["n", 0], si: "x" }], "string op target is not a string (got number)"],
    [
      [{ p: ["o", "s", 1], sd: "zz" }],
      'sd verification failed: expected "zz" at index 1, found "bc"',
    ],
    [[{ p: ["o", "s"], li: 1 }], "list op target parent is not an array"],
    [[{ p: ["o", "s"], ld: 1 }], "list op target parent is not an array"],
    [[{ p: ["o", "s"], lm: 1 }], "list op target parent is not an array"],
    [[{ p: ["a", "0"], li: 1 }], "list op requires numeric final path element"],
    [[{ p: ["a", -1], lm: 0 }], "lm source index -1 out of bounds"],
    [[{ p: ["a", 2], lm: 0 }], "lm source index 2 out of bounds"],
    [[{ p: ["a", 0], lm: -1 }], "lm destination index -1 out of bounds"],
    [[{ p: ["a", 0], lm: 2 }], "lm destination index 2 out of bounds"],
    [[{ p: ["a", -1], ld: 1 }], "ld index -1 out of bounds"],
    [[{ p: ["a", 2], ld: null }], "ld index 2 out of bounds"],
    [[{ p: ["a", -1], li: 1 }], "li index -1 out of bounds"],
    [[{ p: ["a", 3], li: 1 }], "li index 3 out of bounds"],
    [[{ p: ["a", 0], oi: 1 }], "object op target parent is not an object"],
    [[{ p: ["a", 0], od: 1 }], "object op target parent is not an object"],
    [[{ p: ["o", 0], oi: 1 }], "object op requires string final path element"],
    [[{ p: ["o", "q"], od: 1 }], 'od key "q" missing from parent object'],
    [[{ p: ["n"] }], "op contains no recognized action field"],
    [[{ p: ["n"], na: undefined }], "op contains no recognized action field"],
  ])("%j: %s", (ops, reason) => {
    const rendered = (ops[0] as Json0Op).p.map((part) => JSON.stringify(part)).join(", ");
    expect(() => applyOp(asDoc(doc), ops as Json0Op[])).toThrow(
      expect.objectContaining({
        code: "ot_path_invalid",
        message: `JSON0 op path [${rendered}] is invalid: ${reason}`,
        hint: "Verify the op path matches the current document shape (parent containers must exist and have the correct type).",
      }),
    );
  });

  it("explains a mismatched ld as cache drift", () => {
    expect(() => applyOp(asDoc(doc), [{ p: ["a", 0], ld: 5 }])).toThrow(
      expect.objectContaining({
        code: "ot_path_invalid",
        message:
          "JSON0 ld verification failed at path [a, 0]: existing element does not match provided ld value",
        hint: "The cached document drifted from the server snapshot. Refresh the trip before retrying.",
      }),
    );
  });

  it.fails("applies a rich-text payload sent as a Delta object, as the reference type does", () => {
    // BUG: an {ops: [...]} payload is silently dropped, leaving the cache stale.
    const next = applyOp(asDoc({ text: { ops: [{ insert: "b" }] } }), [
      { p: ["text"], t: "rich-text", o: { ops: [{ insert: "a" }] } },
    ]);
    expect(next).toEqual({ text: { ops: [{ insert: "ab" }] } });
  });
});

/**
 * Differential test against the reference ot-json0 and rich-text types, which
 * share no code with src/ot. A failing seed reproduces exactly.
 */
describe("applyOp – matches the reference OT types", () => {
  json0.type.registerSubtype(richText.type);
  const reference = richText.type as {
    apply(doc: unknown, delta: unknown): unknown;
  };
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  type Random = (below: number) => number;
  /** mulberry32, so every run sees the same documents and ops. */
  function seeded(seed: number): Random {
    let state = seed;
    return (below) => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (((t ^ (t >>> 14)) >>> 0) % below) | 0;
    };
  }
  // Not `must`: null is one of the values being picked
  const pick = <T>(random: Random, items: T[]): T => {
    const chosen = random(items.length);
    for (const [index, item] of items.entries()) if (index === chosen) return item;
    throw new Error("Nothing to pick from");
  };

  const KEYS = ["a", "b", "c", "d"];
  const text = (random: Random) =>
    Array.from({ length: 1 + random(4) }, () =>
      pick(random, ["x", "y", " ", "\n", "é", "1", "😀"]),
    ).join("");
  const attributes = (random: Random, values: unknown[]) => {
    const entries = ["bold", "italic", "list"]
      .filter(() => random(4) === 0)
      .map((key) => [key, pick(random, values)] as const);
    return entries.length ? { attributes: Object.fromEntries(entries) } : {};
  };
  const insertOp = (random: Random) => ({
    insert: random(5) === 0 ? { image: text(random) } : text(random),
    ...attributes(random, [true, "bullet"]),
  });
  const richDoc = (random: Random) =>
    reference.apply(
      { ops: [] },
      Array.from({ length: random(5) }, () => insertOp(random)),
    );

  function value(random: Random, depth: number): unknown {
    switch (random(depth > 2 ? 3 : 6)) {
      case 0:
        return random(100);
      case 1:
        return text(random);
      case 2:
        return pick(random, [true, false, null]);
      case 3:
        return copy(richDoc(random));
      case 4:
        return Array.from({ length: random(4) }, () => value(random, depth + 1));
      default:
        return Object.fromEntries(
          KEYS.filter(() => random(2) === 0).map((key) => [key, value(random, depth + 1)]),
        );
    }
  }

  type Path = (string | number)[];
  function nodes(node: unknown, path: Path = []): { path: Path; node: unknown }[] {
    const children =
      typeof node === "object" && node !== null && !("ops" in node)
        ? Object.entries(node).flatMap(([key, child]) =>
            nodes(child, [...path, Array.isArray(node) ? Number(key) : key]),
          )
        : [];
    return [{ path, node }, ...children];
  }

  function change(random: Random, doc: { ops: { insert: unknown }[] }): unknown[] {
    let left = doc.ops.reduce(
      (n, op) => n + (typeof op.insert === "string" ? op.insert.length : 1),
      0,
    );
    const ops: unknown[] = [];
    for (let i = random(5); i >= 0; i--) {
      const kind = random(3);
      if (kind === 0 || left === 0) {
        ops.push(insertOp(random));
        continue;
      }
      const length = 1 + random(left);
      left -= length;
      ops.push(
        kind === 1
          ? { delete: length }
          : { retain: length, ...attributes(random, [true, "ordered", null]) },
      );
    }
    return ops;
  }

  /** Every component that is valid for `doc` at one randomly chosen node. */
  function component(random: Random, doc: unknown): Json0Op {
    const { path, node } = pick(random, nodes(doc));
    const options: Json0Op[] = [];
    const key = path.at(-1);
    if (Array.isArray(node)) {
      options.push({ p: [...path, random(node.length + 1)], li: value(random, 2) });
      if (node.length) {
        const i = random(node.length);
        options.push({ p: [...path, i], ld: node[i] });
        options.push({ p: [...path, i], ld: node[i], li: value(random, 2) });
        options.push({ p: [...path, i], lm: random(node.length) });
      }
    } else if (typeof node === "object" && node !== null && "ops" in node) {
      const delta = node as { ops: { insert: unknown }[] };
      options.push({ p: path, t: "rich-text", o: change(random, delta) });
    } else if (typeof node === "object" && node !== null) {
      const object = node as Record<string, unknown>;
      const name = pick(random, KEYS);
      if (!(name in object)) options.push({ p: [...path, name], oi: value(random, 2) });
      else {
        options.push({ p: [...path, name], od: object[name] });
        options.push({ p: [...path, name], od: object[name], oi: value(random, 2) });
      }
    } else if (typeof node === "number") {
      options.push({ p: path, na: random(21) - 10 });
    } else if (typeof node === "string" && key !== undefined) {
      const at = random(node.length + 1);
      options.push({ p: [...path, at], si: text(random) });
      if (at < node.length) {
        options.push({ p: [...path, at], sd: node.slice(at, at + 1 + random(node.length - at)) });
      }
    }
    return options.length ? copy(pick(random, options)) : component(random, doc);
  }

  it("agrees on 2000 random documents and op sequences", () => {
    const kinds = new Set<string>();
    for (let seed = 1; seed <= 2000; seed++) {
      const random = seeded(seed);
      const start = {
        a: value(random, 1),
        b: [value(random, 1), value(random, 1)],
        c: richDoc(random),
        d: { a: text(random), b: random(9) },
      };
      const original = copy(start);
      let expected: unknown = copy(start);
      const ops: Json0Op[] = [];
      for (let i = random(6); i >= 0; i--) {
        const op = component(random, expected);
        ops.push(op);
        kinds.add(Object.keys(op).sort().join());
        expected = copy(json0.type.apply(expected, [copy(op)]));
      }
      expect(
        copy(applyOp(asDoc(start), copy(ops))),
        `seed ${String(seed)}: ${JSON.stringify(ops)}`,
      ).toEqual(expected);
      expect(start).toEqual(original);
    }
    expect([...kinds].sort()).toEqual([
      "ld,li,p",
      "ld,p",
      "li,p",
      "lm,p",
      "na,p",
      "o,p,t",
      "od,oi,p",
      "od,p",
      "oi,p",
      "p,sd",
      "p,si",
    ]);
  });
});

describe("applyOp – null path element from the wire", () => {
  it.each<[string, Json0Op, string]>([
    [
      "final element",
      { p: ["title", null as unknown as string], oi: "x" },
      'JSON0 op path ["title", null] is invalid: final path element is null',
    ],
    [
      "string key",
      { p: [null as unknown as string, 0], si: "x" },
      "JSON0 op path [null, 0] is invalid: string key path element is null",
    ],
  ])("rejects a null %s with the invalid-path error", (_name, op, message) => {
    expect(() => applyOp(fresh(queenstownTrip), [op])).toThrow(
      expect.objectContaining({ code: "ot_path_invalid", message }),
    );
  });
});
