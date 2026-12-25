import { describe, expect, it } from "vitest";
import {
  beside,
  blockName,
  findItem,
  insertionIndex,
  POSITION_HELP,
  shortName,
} from "../../src/tools/items.ts";
import type { Block, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";
import { lisbonTrip, noteBlock, placeBlock, S } from "../support/trips.ts";

/** The lisbon trip with `words` as notes in the Food list, numbered from 800. */
const noted = (...words: string[]): TripPlan => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.food]).blocks.push(
    ...words.map((word, i) => noteBlock(800 + i, `${word}\n`)),
  );
  return trip;
};

const found = (trip: TripPlan, ref: string) => findItem(trip, ref, "block").block.id;

const many = Array.from({ length: 12 }, (_, i) => `kiwi ${String(i + 1)}`);

describe("findItem", () => {
  it.each<[string, string[], string, number]>([
    ["a number of two figures", many, "12th kiwi", 811],
    ["the last", many, "last kiwi", 811],
    ["a kind after an ordinal", ["kiwi", "kiwi two"], "2nd note: kiwi", 801],
    ["a kind word inside the text", ["a note: kiwi"], "a note: kiwi", 800],
    ["spacing around the whole", ["kiwi"], "  note: kiwi  ", 800],
    ["spacing inside", ["ripe\n\n  kiwi"], "ripe   kiwi", 800],
    ["a day after words that are there as typed", ["kiwi on day 1"], "kiwi on day 1", 0],
    ["the last 'on' as the day", ["kiwi on toast"], "toast on kiwi on day 1", 0],
  ])("reads %s", (_what, words, ref, id) => {
    const trip = noted(...words);
    if (id) expect(found(trip, ref)).toBe(id);
    else expect(() => found(trip, ref)).toThrow("No itinerary block");
  });

  it("narrows by the day only when the words are not there as typed", () => {
    const trip = noted("kiwi", "melon on day 1");
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(900, "kiwi\n"));
    expect(found(trip, "kiwi on day 1")).toBe(900);
    expect(() => found(trip, "kiwi on Narnia")).toThrow("No itinerary block");
    expect(() => found(trip, "on day 1x")).toThrow("No itinerary block");
  });

  it("finds nothing for a kind the words are not in", () => {
    expect(() => found(noted("kiwi"), "checklist: kiwi")).toThrow("No itinerary block");
  });

  it("says which reference was ambiguous", () => {
    expect(() => findItem(noted("kiwi", "kiwi"), "kiwi", "position")).toThrow(
      'The position reference "kiwi" is ambiguous',
    );
  });

  it.each<[number, string]>([
    [40, "x".repeat(40)],
    [41, `${"x".repeat(37)}…`],
  ])("names a note of %d characters", (length, shown) => {
    expect(blockName(noteBlock(1, `${"x".repeat(length)}\n`))).toBe(`note "${shown}"`);
  });

  it("names a note on one line", () => {
    expect(blockName(noteBlock(1, "a \n\n b\n"))).toBe('note "a b"');
  });
});

describe("insertionIndex", () => {
  const at = (position: string) => insertionIndex(position, 9, (ref) => (ref === "Tea" ? 3 : -5));

  it.each<[string, number]>([
    [" First ", 0],
    [" LAST ", 9],
    ["before:Tea", 3],
    ["before : Tea", 3],
    ["after: Tea", 4],
    ["After   Tea", 4],
  ])("reads %j", (position, index) => {
    expect(at(position)).toBe(index);
  });

  it.each(["not before Tea", "beforeTea", "before", ""])("refuses %j", (position) => {
    expect(() => at(position)).toThrow("Unknown position");
  });
});

describe("references in one list", () => {
  const food = (trip: TripPlan) => must(trip.itinerary.sections[S.food]).id;
  const inFood = (trip: TripPlan, ref: string) =>
    findItem(trip, ref, "position", food(trip)).block.id;

  it("offers only references that work in that list", () => {
    const trip = noted("kiwi", "kiwi");
    must(trip.itinerary.sections[S.notes]).blocks.push(noteBlock(900, "kiwi\n"));

    expect(() => inFood(trip, "kiwi")).toThrow(
      expect.objectContaining({ hint: expect.stringContaining("An undated list") as string }),
    );
  });

  it("chooses none of several that an ordinal and a day still leave", () => {
    const trip = noted("kiwi one", "kiwi two");
    expect(() => inFood(trip, "kiwi")).toThrow("is ambiguous");
  });

  it("reads a kind only at the start", () => {
    const trip = noted("see note: kiwi", "kiwi");
    expect(found(trip, "see note: kiwi")).toBe(800);
  });

  it("counts a word ordinal before a kind", () => {
    expect(found(noted("kiwi a", "kiwi b"), "second note: kiwi")).toBe(801);
  });

  it("applies the day though the words were found without it", () => {
    const trip = noted("kiwi on day 1");
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(900, "kiwi\n"));
    expect(found(trip, "kiwi on day 1")).toBe(900);
  });
});

describe("notes of one day that the trip counts otherwise", () => {
  it("are offered with the day in the reference, which then works", () => {
    const trip = noted();
    const day = (section: number) => must(trip.itinerary.sections[section]);
    day(S.day1).blocks.push(noteBlock(900, "kiwi\n"));
    day(S.day2).blocks.push(noteBlock(901, "kiwi\n"), noteBlock(902, "kiwi\n"));
    const inDay2 = (ref: string) => findItem(trip, ref, "position", day(S.day2).id).block.id;

    expect(() => inDay2("kiwi")).toThrow('[use "2nd kiwi on 2026-05-04"]');
    expect(() => inDay2("2nd kiwi")).toThrow('[use "1st kiwi on 2026-05-04"]');
    expect(inDay2("2nd kiwi on 2026-05-04")).toBe(902);
  });
});

/** Belem Tower is on day 1; day 2 only speaks of it, and has one of two Teas. */
const spread = (): TripPlan => {
  const trip = noted();
  const day = (section: number) => must(trip.itinerary.sections[section]).blocks;
  day(S.day1).push(placeBlock(901, "Tea"));
  day(S.day2).push(noteBlock(902, "Buy Belem Tower tickets\n"), placeBlock(903, "Tea"));
  return trip;
};

const inDay2 = (trip: TripPlan, ref: string, label = "position") =>
  findItem(trip, ref, label, must(trip.itinerary.sections[S.day2]).id).block.id;

/** The message and hint of the refusal. */
const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    const { message, hint } = err as { message: string; hint?: string };
    return hint ? `${message}\n${hint}` : message;
  }
  return "nothing was refused";
};

describe("what a list may not decide against the trip", () => {
  it.each(["Belem Tower", "  Belem Tower", "Belem Tower on day 1", "belem  tower"])(
    "sends %j to the day that has it",
    (ref) => {
      expect(refusal(() => inDay2(spread(), ref))).toContain("is in day 2026-05-03");
    },
  );

  it("reads past an article to the name", () => {
    const trip = spread();
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(910, "at the Belem Tower\n"));
    expect(refusal(() => inDay2(trip, "the Belem Tower"))).toContain("is in day 2026-05-03");
  });

  it("says what the destination has instead", () => {
    expect(refusal(() => inDay2(spread(), "Belem Tower"))).toBe(
      '"Belem Tower" is not in the destination; it is in day 2026-05-03. Nothing was changed. To mean a note or checklist that says so, write "note: Belem Tower" or "checklist: Belem Tower".',
    );
    expect(refusal(() => inDay2(spread(), "Castle"))).toBe(
      '"Castle" is not in the destination; it is in "Places to visit". Nothing was changed. To mean a note or checklist that says so, write "note: Castle" or "checklist: Castle".',
    );
  });

  it("refuses a name that no place in the destination has on the day named", () => {
    expect(refusal(() => inDay2(spread(), "Belem Tower on day 2"))).toBe(
      'No place or booking matches "Belem Tower on day 2"; "Belem Tower" is in day 2026-05-03. Nothing was changed. To mean a note or checklist that says so, write "note: Belem Tower on day 2" or "checklist: Belem Tower on day 2".',
    );
  });

  it.each(["2nd Tea", "  2nd Tea", "the 2nd Tea", "my second Tea"])(
    "does not count %j apart",
    (ref) => {
      expect(refusal(() => inDay2(spread(), ref))).toContain("counts differently");
    },
  );

  it("lists what the destination has, each with a reference that works", () => {
    expect(refusal(() => inDay2(spread(), "1st Tea"))).toBe(
      '"1st Tea" counts differently in day 2026-05-04 and over the whole trip, as the lists show, so nothing was changed. In day 2026-05-04:\n  1. Tea — day 2026-05-04 [use "Tea"]\nCall this tool again with the reference shown by the one you mean.',
    );
  });

  it("says a later one is elsewhere, not that the counts differ", () => {
    const trip = spread();
    must(trip.itinerary.sections[S.day1]).blocks.push(placeBlock(904, "Tea"));
    expect(refusal(() => inDay2(trip, "2nd Tea"))).toContain("is in day 2026-05-03");
    expect(refusal(() => inDay2(trip, "3rd Tea"))).toContain("counts differently");
    expect(refusal(() => inDay2(trip, "2nd Castle"))).toContain("No place or booking matches");
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(905, "melon\n"));
    expect(refusal(() => inDay2(trip, "1st melon"))).toContain("is in day 2026-05-03");
  });

  it("reads an ordinal after a kind, and a kind spaced as typed", () => {
    const trip = noted("melon", "melon two");
    must(trip.itinerary.sections[S.notes]).blocks.push(noteBlock(905, "melon first\n"));
    const inFood = (ref: string) => () =>
      findItem(trip, ref, "position", must(trip.itinerary.sections[S.food]).id);
    for (const ref of ["note: 1st melon", "note:1st melon", "1st  note:  melon"]) {
      expect(refusal(inFood(ref)), ref).toContain("counts differently");
    }
    expect(found(trip, "3rd note: melon")).toBe(801);
  });

  it("offers a day only to the notes that need it", () => {
    const trip = spread();
    must(trip.itinerary.sections[S.day1]).blocks.push(noteBlock(906, "plum\n"));
    must(trip.itinerary.sections[S.day2]).blocks.push(
      noteBlock(907, "plum\n"),
      noteBlock(908, "plum jam\n"),
    );
    expect(refusal(() => inDay2(trip, "plum", "after target"))).toBe(
      'The after target reference "plum" is ambiguous:\n  1. note "plum" — day 2026-05-04 [use "1st plum on 2026-05-04"]\n  2. note "plum jam" — day 2026-05-04 [use "2nd plum on 2026-05-04"]\nCall this tool again with the reference shown by the one you mean.',
    );
  });

  it.each<[string, string]>([
    ["position", "use 'first' or 'last', or name a neighbour only one item matches"],
    ["before target", "give `position` (a number) instead"],
  ])("points an undated list elsewhere for a %s", (label, way) => {
    const trip = noted("plum", "plum");
    must(trip.itinerary.sections[S.notes]).blocks.push(noteBlock(909, "plum\n"));
    const id = must(trip.itinerary.sections[S.food]).id;
    expect(refusal(() => findItem(trip, "plum", label, id))).toBe(
      `The ${label} reference "plum" is ambiguous:\n  1. note "plum" — "Food"\n  2. note "plum" — "Food"\nAn undated list cannot be counted apart from the trip: ${way}.`,
    );
  });
});

describe("shortName", () => {
  it.each<[object, string]>([
    [{ type: "rentalCar" }, "rental car"],
    [{ type: "mystery" }, "mystery block"],
    [{ type: "note", text: { ops: [{ insert: "kiwi\n" }] } }, 'note "kiwi"'],
    [{ type: "checklist", title: "", items: [] }, "checklist block"],
    [{ type: "place", place: { name: "Tea" } }, "Tea"],
  ])("names %o", (block, name) => {
    expect(shortName({ id: 1, ...block } as Block)).toBe(name);
  });
});

/** The lisbon trip with these places and notes added to day 1. */
const onDay1 = (places: string[], notes: string[] = []): TripPlan => {
  const trip = noted();
  must(trip.itinerary.sections[S.day1]).blocks.push(
    ...places.map((name, i) => placeBlock(920 + i, name)),
    ...notes.map((words, i) => noteBlock(940 + i, `${words}\n`)),
  );
  return trip;
};

describe("a name that starts with an ordinal, with a day", () => {
  it.each<[string[], string]>([
    [["Second Cup", "Cup Bar"], "Second Cup on day 1"],
    [["The Last Bookstore", "City Bookstore"], "The Last Bookstore on May 3"],
    [["The Last Bookstore", "City Bookstore"], "the Last Bookstore on day 1"],
  ])("takes %j by its own name in %j", (places, ref) => {
    expect(found(onDay1(places), ref)).toBe(920);
  });

  it("says the name it looked for when the day has it not", () => {
    expect(refusal(() => found(onDay1(["Second Cup"]), "Second Cup on day 2"))).toContain(
      '"Second Cup" is in day 2026-05-03',
    );
  });
});

describe("words a note says that a place only partly has", () => {
  it.each<[string, string, string]>([
    ["Adelaide Zoo", "first aid", "first aid"],
    ["Night Market", "first night", "our first night"],
    ["Night Market", "the first night on day 1", "first night out"],
  ])("lists %s and the note for %j", (place, ref, words) => {
    const message = refusal(() => found(onDay1([place], [words]), ref));
    expect(message).toContain("nothing was changed");
    expect(message).toContain(`1. note "${words}" — day 2026-05-03`);
    expect(message).toContain(`2. ${place} — day 2026-05-03`);
    expect(message).toContain(`write "note: ${ref}" or "checklist: ${ref}"`);
    expect(found(onDay1([place], [words]), `note: ${ref}`)).toBe(940);
    expect(found(onDay1([place], [words]), place)).toBe(920);
  });

  it("takes the place when it is called just that", () => {
    expect(found(onDay1(["Night"], ["first night"]), "first Night")).toBe(920);
  });

  it("takes the place when no note says the whole of it", () => {
    expect(found(onDay1(["Night Market"], ["late night"]), "first night")).toBe(920);
    expect(found(onDay1(["Night Market"], ["first night"]), "night")).toBe(920);
  });
});

describe("the article before the words of a note", () => {
  it.each(["the dinner reservation", "my dinner reservation", "The Dinner reservation"])(
    "is ignored in %j",
    (ref) => {
      expect(found(onDay1([], ["Dinner reservation at 8"]), ref)).toBe(940);
    },
  );

  it.each(["first aid", "the first aid"])("leaves two notes for %j to choose from", (ref) => {
    expect(refusal(() => found(onDay1([], ["first aid", "first aid kit"]), ref))).toContain(
      "is ambiguous",
    );
  });
});

describe("when nothing is found", () => {
  it.each(["plum", "2nd plum on day 1"])("says how to look for the words of %j", (ref) => {
    const message = refusal(() => found(noted(), ref));
    expect(message).toContain('write "note: " or "checklist: " and a few words from it.');
    expect(message).not.toContain(`note: ${ref}`);
  });

  it("does not say it of a reference that says it", () => {
    expect(refusal(() => found(noted(), "note: plum"))).not.toContain("write");
  });
});

describe("a doubled ordinal", () => {
  it.each(["1st first aid", "the 1st first aid", "1st first aid on day 1"])(
    "reads %j as the first of what is called first aid",
    (ref) => {
      expect(found(onDay1(["Adelaide Zoo"], ["first aid"]), ref)).toBe(940);
      expect(found(onDay1(["Adelaide Zoo", "First Aid Post"]), ref)).toBe(921);
    },
  );

  it("takes a name that is all of it, article or not", () => {
    expect(found(onDay1(["Adelaide Zoo", "The Last Resort"]), "1st the last resort")).toBe(921);
    expect(found(onDay1(["Last Resort"]), "1st the last resort")).toBe(920);
  });

  it("says where such a place is when the day has none", () => {
    const trip = onDay1(["Adelaide Zoo", "First Aid Post"]);
    expect(refusal(() => found(trip, "1st first aid on day 2"))).toContain(
      '"first aid" is in day 2026-05-03.',
    );
  });
});

describe("what tells a reference from its like", () => {
  it("takes a kind only from the start", () => {
    expect(found(onDay1([], ["Read note: bring ID"]), "Read note: bring ID")).toBe(940);
  });

  it("does not take a kind from the middle of the words", () => {
    expect(found(onDay1([], ["see checklist: passports"]), "see checklist: passports")).toBe(940);
  });

  it("takes a place whose own name ends in a day", () => {
    expect(found(onDay1(["Brunch on day 2"]), "Brunch on day 2")).toBe(920);
  });

  it("ignores the article of a note's words after an ordinal", () => {
    const trip = onDay1([], ["dinner reservation", "dinner reservation"]);
    expect(found(trip, "2nd the dinner reservation on day 1")).toBe(941);
  });

  it("names an untitled checklist by its first item", () => {
    const trip = lisbonTrip();
    const block = must(
      must(trip.itinerary.sections[S.day1]).blocks.find((b) => b.type === "checklist"),
    );
    delete (block as { title?: string }).title;
    expect(blockName(block)).toBe('checklist "Buy transit card"');
  });

  it("reads a day only after ' on '", () => {
    expect(found(onDay1([], ["Gym day 2"]), "note: Gym day 2")).toBe(940);
  });

  it("takes spaces around a reference for nothing", () => {
    const trip = onDay1(["Night Market"], ["first night"]);
    expect(refusal(() => found(trip, "  the first night "))).toContain(
      'write "note: the first night" or "checklist: the first night"',
    );
  });

  it("takes a place called just what was typed, article and all", () => {
    const trip = onDay1(["The Bookstore", "City Bookstore"]);
    expect(found(trip, "The Bookstore")).toBe(920);
  });

  it("takes a booking that answers to the name over words in a note", () => {
    const trip = onDay1(["Tap Room"], ["first tap"]);
    must(trip.itinerary.sections[S.flights]).blocks.push({
      id: 990,
      type: "train",
      carrier: "Tap",
    } as unknown as Block);
    expect(refusal(() => found(trip, "first tap"))).not.toContain("may be the words");
  });

  it("says where a place is when the day named has none, whatever a note there says", () => {
    const trip = onDay1(["Night Market"]);
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(950, "first night\n"));
    expect(refusal(() => found(trip, "first night on day 2"))).toContain(
      "No place or booking matches",
    );
    expect(found(trip, "first night on day 1")).toBe(920);
  });

  it("prefers the note that says all the words to one that says some", () => {
    expect(found(onDay1([], ["first aid", "bring aid"]), "first aid")).toBe(940);
  });
});

describe("the refusals in full", () => {
  it.each([9, 10])("lists a place and %i notes that may be meant", (notes) => {
    const trip = onDay1(["Night Market"], Array<string>(notes).fill("first night"));
    const lines = Array.from(
      { length: Math.min(notes + 1, 10) },
      (_, i) => `  ${String(i + 1)}. note "first night" — day 2026-05-03`,
    );
    if (notes === 9) lines[9] = "  10. Night Market — day 2026-05-03";
    const cut = notes === 9 ? "" : " (10 of 11 shown)";
    expect(refusal(() => found(trip, " first night "))).toBe(
      `" first night " may be the words of a note or checklist, or a place, so nothing was changed${cut}:\n${lines.join("\n")}\nFor the words, write "note: first night" or "checklist: first night"; for a place, give its full name.`,
    );
  });

  it("names every day that has a place the day asked for has not", () => {
    const trip = onDay1(["Cup Bar"]);
    must(trip.itinerary.sections[S.day2]).blocks.push(placeBlock(960, "Cup Den"));
    expect(refusal(() => found(trip, "cup on day 3"))).toContain(
      '"cup" is in day 2026-05-03, day 2026-05-04. Nothing was changed.',
    );
  });

  it("offers no way by words to what was asked for by words", () => {
    expect(refusal(() => found(noted(), "note: plum"))).toBe(
      'No itinerary block matching "note: plum" was found in "Lisbon Getaway".\nUse wanderlog_get_trip to inspect the current itinerary, then retry with a more specific name or role.',
    );
    expect(refusal(() => inDay2(noted(), "note: tram"))).toBe(
      '"note: tram" is not in the destination; it is in "Notes". Nothing was changed.',
    );
  });

  it("counts notes asked for by words as notes", () => {
    const trip = noted();
    must(trip.itinerary.sections[S.day2]).blocks.push(noteBlock(970, "Take tram 28\n"));
    expect(refusal(() => inDay2(trip, "1st note: tram"))).toBe(
      '"1st note: tram" counts differently in day 2026-05-04 and over the whole trip, as the lists show, so nothing was changed. In day 2026-05-04:\n  1. note "Take tram 28" — day 2026-05-04 [use "1st note: tram on 2026-05-04"]\nCall this tool again with the reference shown by the one you mean.',
    );
  });

  it("offers no reference that reaches another entry", () => {
    const trip = onDay1(["Cup Zero"]);
    must(trip.itinerary.sections[S.day2]).blocks.push(
      ...["Cup Bar", "Cup Den", "Second Cup Coffee", "Second Cup Coffee"].map((name, i) =>
        placeBlock(980 + i, name),
      ),
    );
    const message = refusal(() => inDay2(trip, "Second Cup"));
    expect(message).toContain('1. Cup Bar — day 2026-05-04 [use "Cup Bar"]');
    expect(message).toContain("2. Second Cup Coffee — day 2026-05-04");
    for (const [, position, offered] of message.matchAll(/(\d)\. .*\[use "([^"]+)"\]/g)) {
      expect(inDay2(trip, String(offered))).toBe(979 + (position === "1" ? 1 : 3));
    }
  });

  it("asks again by day when only some entries cannot be told apart", () => {
    const trip = onDay1(["Second Cup Zero"]);
    must(trip.itinerary.sections[S.day2]).blocks.push(
      ...["Second Cup Coffee", "Second Cup Coffee", "Second Cup Express"].map((name, i) =>
        placeBlock(980 + i, name),
      ),
    );
    const message = refusal(() => inDay2(trip, "Second Cup"));
    expect(message).toContain('[use "1st Second Cup on 2026-05-04"]');
    expect(inDay2(trip, "1st Second Cup on 2026-05-04")).toBe(980);
  });
});

describe("a position", () => {
  it.each(["before Cast\nle", "before x\n"])("is one line: %j", (position) => {
    const run = () => insertionIndex(position.trimEnd() + "\ny", 1, () => 0);
    expect(run).toThrow("Unknown position");
  });

  it.each([
    ["  before Castle", 0, ", before a"],
    ["After: Castle", 1, ", after a"],
    ["last", 1, ""],
    [undefined, 1, ""],
  ])("says what %j is beside", (position, at, said) => {
    expect(beside(position, ["a"], at, String)).toBe(said);
  });

  it("is described to the model", () => {
    expect(POSITION_HELP).toContain("'before <item>' or 'after <item>'");
  });
});
