import { describe, expect, it } from "vitest";
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import { buildSectionObject, findSectionByRef } from "../../src/tools/shared.ts";
import { addSection } from "../../src/tools/add-section.ts";
import { deleteSection } from "../../src/tools/delete-section.ts";
import { updateSection } from "../../src/tools/update-section.ts";
import type { TripPlan } from "../../src/types.ts";
import { checklistTrip } from "../fixtures/checklist-trip.ts";
import { must } from "../support/must.ts";
import { failure, reply, success, toolContext } from "../support/tool-context.ts";
import { lisbonTrip, newSection, noteBlock, placeBlock, S } from "../support/trips.ts";

function fresh(trip: TripPlan): TripPlan {
  return structuredClone(trip);
}

function makeFakeContext(trip: TripPlan): {
  ctx: AppContext;
  submittedOps: Json0Op[][];
} {
  const submittedOps: Json0Op[][] = [];
  const entry = { snapshot: structuredClone(trip), version: 1, geos: [] };
  const ctx = {
    userId: 3656632,
    pool: {
      get: () => ({
        isSubscribed: true,
        version: 1,
        submit(ops: Json0Op[]) {
          submittedOps.push(ops);
          return Promise.resolve();
        },
      }),
    },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[], version: number) => {
        entry.snapshot = applyOp(entry.snapshot, ops);
        entry.version = version;
      },
      invalidate: () => undefined,
    },
  } as unknown as AppContext;
  return { ctx, submittedOps };
}

// ---------------------------------------------------------------------------
// buildSectionObject
// ---------------------------------------------------------------------------

/** A default list without a heading is known for what it is only as the trip's one list. */
function onlyList() {
  const trip = headed("");
  trip.itinerary.sections = trip.itinerary.sections.filter(
    (section) => section.heading !== "Food" && section.heading !== "Sights",
  );
  return trip;
}

describe("buildSectionObject", () => {
  it("produces the correct shape with a heading", () => {
    const s = buildSectionObject("Food & Drink");
    expect(s.type).toBe("normal");
    expect(s.mode).toBe("placeList");
    expect(s.heading).toBe("Food & Drink");
    expect(s.date).toBeNull();
    expect(s.blocks).toEqual([]);
    expect(s.text).toEqual({ ops: [{ insert: "\n" }] });
    expect(s.placeMarkerColor).toBe("#3498db");
    expect(s.placeMarkerIcon).toBe("map-marker");
    expect(typeof s.id).toBe("number");
    expect(s.id).toBeGreaterThanOrEqual(0);
    expect(s.id).toBeLessThan(1_000_000_000);
  });

  it("accepts an empty heading", () => {
    const s = buildSectionObject("");
    expect(s.heading).toBe("");
  });

  it("generates unique IDs across calls", () => {
    const ids = new Set(Array.from({ length: 50 }, () => buildSectionObject("X").id));
    expect(ids.size).toBeGreaterThan(45);
  });
});

// ---------------------------------------------------------------------------
// findSectionByRef
// ---------------------------------------------------------------------------

describe("findSectionByRef", () => {
  it("finds 'places to visit' alias", () => {
    const trip = fresh(checklistTrip);
    const result = findSectionByRef(trip, "places to visit");
    expect(result).not.toBeNull();
    expect(must(result).section.heading).toBe("Places to visit");
  });

  it("finds 'places' alias (short form)", () => {
    const trip = fresh(checklistTrip);
    const result = findSectionByRef(trip, "places");
    expect(result).not.toBeNull();
    expect(must(result).section.heading).toBe("Places to visit");
  });

  it("finds a section by its exact heading", () => {
    const trip = fresh(checklistTrip);
    const result = findSectionByRef(trip, "Notes");
    expect(result).not.toBeNull();
    expect(must(result).section.heading).toBe("Notes");
    expect(must(result).index).toBe(0);
  });

  it("matches heading case-insensitively", () => {
    const trip = fresh(checklistTrip);
    const result = findSectionByRef(trip, "notes");
    expect(result).not.toBeNull();
    expect(must(result).index).toBe(0);
  });

  it("returns null for an unknown reference", () => {
    const trip = fresh(checklistTrip);
    expect(findSectionByRef(trip, "Nonexistent Section")).toBeNull();
  });

  it("returns null instead of choosing the first duplicate heading", () => {
    const trip = fresh(checklistTrip);
    trip.itinerary.sections.unshift({
      id: 99,
      type: "textOnly",
      mode: "placeList",
      heading: "Notes",
      date: null,
      blocks: [],
    });
    expect(findSectionByRef(trip, "Notes")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// applyOp round-trip: section list insert (li)
// ---------------------------------------------------------------------------

describe("applyOp – section li", () => {
  it("inserts a new section at the end", () => {
    const doc = fresh(checklistTrip);
    const section = buildSectionObject("Day Trips");
    const insertIndex = doc.itinerary.sections.length;
    const ops: Json0Op[] = [{ p: ["itinerary", "sections", insertIndex], li: section }];
    const next = applyOp(doc, ops);
    expect(next.itinerary.sections).toHaveLength(insertIndex + 1);
    const inserted = must(next.itinerary.sections[insertIndex]);
    expect(inserted.heading).toBe("Day Trips");
    expect(inserted.type).toBe("normal");
    expect(inserted.mode).toBe("placeList");
    expect(inserted.blocks).toEqual([]);
  });

  it("inserts a section at a mid-trip position", () => {
    const doc = fresh(checklistTrip);
    const section = buildSectionObject("Must-See");
    const ops: Json0Op[] = [{ p: ["itinerary", "sections", 1], li: section }];
    const next = applyOp(doc, ops);
    expect(must(next.itinerary.sections[1]).heading).toBe("Must-See");
    // Existing section at index 1 is shifted to index 2
    expect(must(next.itinerary.sections[2]).heading).toBe("Places to visit");
  });
});

// ---------------------------------------------------------------------------
// applyOp round-trip: section heading update (od + oi)
// ---------------------------------------------------------------------------

describe("applyOp – section heading od+oi", () => {
  it("updates a section heading in place", () => {
    const doc = fresh(checklistTrip);
    // Section at index 0 has heading "Notes"
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 0, "heading"],
        od: "Notes",
        oi: "Trip Notes",
      },
    ];
    const next = applyOp(doc, ops);
    expect(must(next.itinerary.sections[0]).heading).toBe("Trip Notes");
    // Other fields on the section should be unchanged
    expect(must(next.itinerary.sections[0]).id).toBe(must(doc.itinerary.sections[0]).id);
  });

  it("clears a heading to empty string", () => {
    const doc = fresh(checklistTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 0, "heading"],
        od: "Notes",
        oi: "",
      },
    ];
    const next = applyOp(doc, ops);
    expect(must(next.itinerary.sections[0]).heading).toBe("");
  });

  it("does not affect sibling sections", () => {
    const doc = fresh(checklistTrip);
    const ops: Json0Op[] = [
      {
        p: ["itinerary", "sections", 0, "heading"],
        od: "Notes",
        oi: "Renamed",
      },
    ];
    const next = applyOp(doc, ops);
    // Section at index 1 ("Places to visit") must be untouched
    expect(must(next.itinerary.sections[1]).heading).toBe(must(doc.itinerary.sections[1]).heading);
  });
});

// ---------------------------------------------------------------------------
// applyOp round-trip: section list delete (ld)
// ---------------------------------------------------------------------------

describe("applyOp – section ld", () => {
  it("removes a section and shifts remaining sections", () => {
    const doc = fresh(checklistTrip);
    const sectionCount = doc.itinerary.sections.length;
    // Delete the section at index 0 ("Notes")
    const target = must(doc.itinerary.sections[0]);
    const ops: Json0Op[] = [{ p: ["itinerary", "sections", 0], ld: target }];
    const next = applyOp(doc, ops);
    expect(next.itinerary.sections).toHaveLength(sectionCount - 1);
    // Former index 1 ("Places to visit") is now at index 0
    expect(must(next.itinerary.sections[0]).heading).toBe("Places to visit");
  });

  it("throws when ld value does not match the existing section", () => {
    const doc = fresh(checklistTrip);
    const staleSection = { ...must(doc.itinerary.sections[0]), heading: "Wrong heading" };
    const ops: Json0Op[] = [{ p: ["itinerary", "sections", 0], ld: staleSection }];
    expect(() => applyOp(doc, ops)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// updateSection guards — must refuse day/places-to-visit/system sections,
// mirroring deleteSection so it can't collide with rename_day or corrupt
// the day structure.
// ---------------------------------------------------------------------------

describe("updateSection guards", () => {
  it("refuses to rename a day (dayPlan) section and points at rename_day", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const res = await updateSection(ctx, {
      trip_key: "T",
      section: "Arrival day",
      heading: "Renamed day",
    });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("rename_day");
    expect(submittedOps).toHaveLength(0);
  });

  it("refuses to rename the 'Places to visit' default list", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const res = await updateSection(ctx, {
      trip_key: "T",
      section: "Places to visit",
      heading: "My places",
    });
    expect(res.isError).toBe(true);
    expect(must(res.content[0]).text).toContain("default place list");
    expect(submittedOps).toHaveLength(0);
  });

  it("allows renaming a genuine custom section", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const res = await updateSection(ctx, {
      trip_key: "T",
      section: "Notes",
      heading: "Trip Notes",
    });
    expect(res.isError).toBeUndefined();
    expect(submittedOps).toHaveLength(1);
    expect(must(submittedOps[0]?.[0])).toMatchObject({
      od: "Notes",
      oi: "Trip Notes",
    });
  });
});

describe("custom section lifecycle safety", () => {
  it("creates, renames, and deletes a uniquely named custom section", async () => {
    const { ctx } = makeFakeContext(checklistTrip);
    const added = await addSection(ctx, {
      trip_key: "T",
      heading: "Sights",
      after_section: "Notes",
    });
    expect(added.isError).toBeUndefined();

    const renamed = await updateSection(ctx, {
      trip_key: "T",
      section: "Sights",
      heading: "Must See",
    });
    expect(renamed.isError).toBeUndefined();

    const deleted = await deleteSection(ctx, {
      trip_key: "T",
      section: "Must See",
    });
    expect(deleted.isError).toBeUndefined();
  });

  it("rejects duplicate headings on create and rename", async () => {
    const { ctx, submittedOps } = makeFakeContext(checklistTrip);
    const added = await addSection(ctx, { trip_key: "T", heading: "notes" });
    expect(added.isError).toBe(true);

    const renamed = await updateSection(ctx, {
      trip_key: "T",
      section: "Notes",
      heading: "Places to visit",
    });
    expect(renamed.isError).toBe(true);
    expect(submittedOps).toHaveLength(0);
  });

  it("rejects ambiguous and day-section delete targets", async () => {
    const trip = fresh(checklistTrip);
    trip.itinerary.sections.unshift({
      id: 99,
      type: "textOnly",
      mode: "placeList",
      heading: "Notes",
      date: null,
      blocks: [],
    });
    const ambiguous = makeFakeContext(trip);
    const ambiguousResult = await deleteSection(ambiguous.ctx, {
      trip_key: "T",
      section: "Notes",
    });
    expect(ambiguousResult.isError).toBe(true);
    expect(must(ambiguousResult.content[0]).text).toContain("ambiguous");
    expect(ambiguous.submittedOps).toHaveLength(0);

    const day = makeFakeContext(checklistTrip);
    const dayResult = await deleteSection(day.ctx, {
      trip_key: "T",
      section: "Arrival day",
    });
    expect(dayResult.isError).toBe(true);
    expect(day.submittedOps).toHaveLength(0);
  });
});

const SECTIONS = ["itinerary", "sections"];
const added = (heading: string) => newSection("normal", heading, "map-marker", "#3498db", []);
const SEE = "Use wanderlog_get_trip to see available sections.";

/**
 * Lisbon whose only untitled section is the Sights list; "(untitled)" refers to it. Undecided: a new
 * trip has a second default list headed "", and whether these tools should treat it as a
 * custom list is not settled. Tests using this record what they do today.
 */
function untitledSights(): TripPlan {
  const trip = headed("Places to visit", "");
  for (const day of [S.day1, S.day2, S.day3]) {
    must(trip.itinerary.sections[day]).heading = `Day ${String(day)}`;
  }
  return trip;
}

/** Lisbon whose Food list holds a note and a place. */
function stockedFood(): TripPlan {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.food]).blocks = [
    noteBlock(900, "Try the tarts\n"),
    placeBlock(901, "Bakery"),
  ];
  return trip;
}

/** Lisbon with a second, identically headed "Food" list. */
function twoFoods(): TripPlan {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.sights]).heading = "Food";
  return trip;
}

/** Lisbon with its day heading and default list headed as given. */
function headed(places: string, sights = "Sights"): TripPlan {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.places]).heading = places;
  must(trip.itinerary.sections[S.sights]).heading = sights;
  return trip;
}

describe("add_section", () => {
  const add = async (args: { heading?: string; after_section?: string }, trip = lisbonTrip()) => {
    const world = toolContext(trip);
    const result = await addSection(world.ctx, { trip_key: "T", ...args });
    return { ...world, result: reply(result) };
  };

  it.each([
    [{ heading: "Bars" }, 9, "Bars", '"Bars" at the end'],
    [{ heading: "Bars", after_section: "food" }, S.food + 1, "Bars", '"Bars" after "Food"'],
    [{}, 9, "", '"(untitled)" at the end'],
  ])("inserts %o", async (args, index, heading, phrase) => {
    const { result, submitted } = await add(args);

    expect(result).toEqual(success(`Added section ${phrase} in "Lisbon Getaway".`));
    expect(submitted).toEqual([[{ p: [...SECTIONS, index], li: added(heading) }]]);
  });

  it("allows the heading a day already uses", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day1]).heading = "Belem";

    const { result } = await add({ heading: "Belem" }, trip);

    expect(result).toEqual(success('Added section "Belem" at the end in "Lisbon Getaway".'));
  });

  const taken = (heading: string) =>
    `A section named "${heading}" already exists in trip "Lisbon Getaway". Choose a unique heading so future mutations can target it safely.`;

  it.each<[string, { heading?: string; after_section?: string }, TripPlan, string]>([
    ["a taken heading", { heading: "  fOOD " }, lisbonTrip(), taken("  fOOD ")],
    [
      "a padded stored heading",
      { heading: "Sights" },
      headed("Places to visit", " SIGHTS "),
      taken("Sights"),
    ],
    ["the reserved word places", { heading: " Places" }, headed(""), taken(" Places")],
    [
      "the reserved default name",
      { heading: "places to VISIT" },
      headed(""),
      taken("places to VISIT"),
    ],
    ["a second untitled list", {}, headed(""), taken("(untitled)")],
    [
      "an unknown anchor",
      { after_section: "Bars" },
      lisbonTrip(),
      `Section "Bars" not found in trip "Lisbon Getaway". ${SEE}`,
    ],
    [
      "an ambiguous anchor",
      { heading: "Bars", after_section: "Food" },
      twoFoods(),
      'Section reference "Food" is ambiguous: 2 sections have that heading. Rename the duplicates in Wanderlog before choosing an insertion point.',
    ],
  ])("refuses %s", async (_case, args, trip, message) => {
    const { result, submitted } = await add(args, trip);

    expect(result).toEqual(failure(message));
    expect(submitted).toEqual([]);
  });

  it("refuses before the login has been checked", async () => {
    const world = toolContext(lisbonTrip(), { signedIn: false });

    const result = await addSection(world.ctx, { trip_key: "T", heading: "Bars" });

    expect(reply(result)).toEqual(failure("User ID not available — auth probe has not completed"));
    expect(world.submitted).toEqual([]);
  });
});

describe("update_section", () => {
  const rename = async (section: string, heading: string, trip = lisbonTrip()) => {
    const world = toolContext(trip);
    const result = await updateSection(world.ctx, { trip_key: "T", section, heading });
    return { ...world, result: reply(result) };
  };

  it.each([
    ["Food", "Bars", S.food, "Food", '"Food" → "Bars"'],
    ["Food", "", S.food, "Food", '"Food" → "(untitled)"'],
    ["food", "FOOD", S.food, "Food", '"Food" → "FOOD"'],
  ])("renames %s to %j", async (section, heading, index, old, phrase) => {
    const { result, submitted } = await rename(section, heading);

    expect(result).toEqual(success(`Renamed section ${phrase} in "Lisbon Getaway".`));
    expect(submitted).toEqual([[{ p: [...SECTIONS, index, "heading"], od: old, oi: heading }]]);
  });

  it("can name an untitled list", async () => {
    const { result } = await rename("(untitled)", "Museums", untitledSights());

    expect(result).toEqual(
      success('Renamed section "(untitled)" → "Museums" in "Lisbon Getaway".'),
    );
  });

  it.each([
    ["Food", "Food", lisbonTrip(), "Food"],
    ["(untitled)", "", untitledSights(), "(untitled)"],
  ])("leaves %j alone when the heading is already %j", async (section, heading, trip, label) => {
    const { result, submitted } = await rename(section, heading, trip);

    expect(result).toEqual(success(`Section heading is already "${label}" — no change made.`));
    expect(submitted).toEqual([]);
  });

  const taken = (heading: string) =>
    `A different section named "${heading}" already exists. Choose a unique heading so future mutations can target it safely.`;

  it.each<[string, string, string, TripPlan, string]>([
    [
      "an unknown section",
      "Bars",
      "x",
      lisbonTrip(),
      `Section "Bars" not found in trip "Lisbon Getaway". ${SEE}`,
    ],
    [
      "an ambiguous section",
      "Food",
      "x",
      twoFoods(),
      'Section reference "Food" is ambiguous: 2 sections have that heading. Rename the duplicates in Wanderlog before retrying.',
    ],
    [
      "the default list",
      "places",
      "x",
      lisbonTrip(),
      'The "Places to visit" section cannot be renamed — it is the trip\'s default place list. Use wanderlog_get_trip to see your custom sections.',
    ],
    [
      "a system section",
      "Flights",
      "x",
      lisbonTrip(),
      'The "Flights" section is a system section and cannot be renamed. Use wanderlog_get_trip to see your custom sections.',
    ],
    ["another list's heading", "Food", " sights ", lisbonTrip(), taken(" sights ")],
    [
      "a padded stored heading",
      "Food",
      "Sights",
      headed("Places to visit", " SIGHTS "),
      taken("Sights"),
    ],
    ["the reserved word places", "Food", "Places ", headed(""), taken("Places ")],
    ["the reserved default name", "Food", "Places To Visit", headed(""), taken("Places To Visit")],
    ["a second untitled list", "Food", "", headed(""), taken("(untitled)")],
  ])("refuses to rename %s", async (_case, section, heading, trip, message) => {
    const { result, submitted } = await rename(section, heading, trip);

    expect(result).toEqual(failure(message));
    expect(submitted).toEqual([]);
  });

  it("allows the heading a day already uses", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day1]).heading = "Belem";

    expect((await rename("Food", "Belem", trip)).result.isError).toBe(false);
  });

  it("refuses a day section by pointing at rename_day", async () => {
    const trip = lisbonTrip();
    must(trip.itinerary.sections[S.day1]).heading = "Belem";

    const { result } = await rename("Belem", "x", trip);

    expect(result).toEqual(
      failure(
        "Day sections cannot be renamed here. Use wanderlog_rename_day to change a day's heading instead.",
      ),
    );
  });

  it("names the default list when it has no heading", async () => {
    const { result } = await rename("Places to visit", "x", onlyList());

    expect(result.text).toContain("default place list");
  });
});

describe("delete_section", () => {
  const remove = async (section: string, trip = lisbonTrip(), force?: boolean) => {
    const world = toolContext(trip);
    const result = await deleteSection(world.ctx, {
      trip_key: "T",
      section,
      ...(force === undefined ? {} : { force }),
    });
    return { ...world, result: reply(result) };
  };

  const noted = (insert: unknown): TripPlan => {
    const trip = lisbonTrip();
    Object.assign(must(trip.itinerary.sections[S.food]), {
      text: { ops: [{ insert }, { insert: "\n" }] },
    });
    return trip;
  };
  const both = (): TripPlan => {
    const trip = stockedFood();
    must(trip.itinerary.sections[S.food]).text = { ops: [{ insert: "Book ahead\n" }] };
    return trip;
  };

  it.each<[string, () => TripPlan, number, string, boolean | undefined]>([
    ["Food", lisbonTrip, S.food, "Food", undefined],
    ["(untitled)", untitledSights, S.sights, "(untitled)", undefined],
    ["Food", () => noted("  "), S.food, "Food", undefined],
    ["Food", lisbonTrip, S.food, "Food", true],
  ])("deletes the empty list %j (%#)", async (section, make, index, label, force) => {
    const trip = make();
    const { result, submitted } = await remove(section, trip, force);

    expect(result).toEqual(success(`Deleted section "${label}" from "Lisbon Getaway".`));
    expect(submitted).toEqual([[{ p: [...SECTIONS, index], ld: trip.itinerary.sections[index] }]]);
  });

  it.each<[string, () => TripPlan, string]>([
    ["two blocks", stockedFood, "2 block(s)"],
    ["a note of its own", () => noted("Book ahead"), 'its own note "Book ahead"'],
    ["an image", () => noted({ image: "x" }), 'its own note ""'],
    ["both", both, '2 block(s), its own note "Book ahead"'],
  ])("deletes a list with %s only when forced, and says so", async (_what, make, held) => {
    for (const force of [undefined, false]) {
      const refused = await remove("Food", make(), force);

      expect(refused.result).toEqual(
        failure(
          `Section "Food" of "Lisbon Getaway" holds ${held}, so it was not deleted.\n\nAsk the user before passing force: true, or move the items first.`,
        ),
      );
      expect(refused.submitted).toEqual([]);
    }
    const trip = make();
    const { result, submitted } = await remove("Food", trip, true);

    expect(result).toEqual(success(`Deleted section "Food" from "Lisbon Getaway", with ${held}.`));
    expect(submitted).toEqual([
      [{ p: [...SECTIONS, S.food], ld: trip.itinerary.sections[S.food] }],
    ]);
  });

  const protectedSection = (name: string) =>
    `The "${name}" section is a default or system section and cannot be deleted.`;
  const dayTrip = lisbonTrip();
  must(dayTrip.itinerary.sections[S.day1]).heading = "Belem";

  it.each<[string, string, TripPlan, string]>([
    [
      "an unknown section",
      "Bars",
      lisbonTrip(),
      `Section "Bars" not found in trip "Lisbon Getaway". ${SEE}`,
    ],
    [
      "an ambiguous section",
      "Food",
      twoFoods(),
      'Section reference "Food" is ambiguous: 2 sections have that heading. Rename the duplicates in Wanderlog before deleting either list.',
    ],
    [
      "a day",
      "Belem",
      dayTrip,
      "Day sections cannot be deleted here. Use wanderlog_update_trip_dates to change the trip's date range instead.",
    ],
    ["a system section", "Flights", lisbonTrip(), protectedSection("Flights")],
  ])("refuses to delete %s", async (_case, section, trip, message) => {
    const { result, submitted } = await remove(section, trip);

    expect(result).toEqual(failure(message));
    expect(submitted).toEqual([]);
  });

  it("calls a protected list with no heading untitled", async () => {
    const { result } = await remove("places", onlyList());

    expect(result).toEqual(failure(protectedSection("(untitled)")));
  });

  it("reports a section that is still there afterwards", async () => {
    const world = toolContext(lisbonTrip(), { apply: (snapshot) => snapshot });

    const result = await deleteSection(world.ctx, { trip_key: "T", section: "Food" });

    expect(reply(result)).toEqual(failure("Deleted section is still present"));
  });
});
