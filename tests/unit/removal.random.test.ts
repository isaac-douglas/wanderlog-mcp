/**
 * Seeded random names and references. A tool that removes must remove nothing unless the
 * reference, with its spacing collapsed, fits exactly one item, and then that one.
 */
import { describe, expect, it } from "vitest";
import { holding } from "../../src/guards.js";
import { must } from "../support/must.ts";
import { toolWorld } from "../support/tool-world.ts";
import { KEY, lisbonTrip, S } from "../support/trips.ts";
import type { TripPlan } from "../../src/types.ts";

let seed = 20261225;
function random(below: number): number {
  seed = (seed * 48271) % 2147483647;
  return seed % below;
}
const PIECES = ["a", "b", "A", " ", "  ", "\n", "milk"];
const some = () => Array.from({ length: random(4) }, () => must(PIECES[random(PIECES.length)]));
/** A stored name: never blank, as the items the tools list have words. */
const name = () => `${random(4) === 0 ? " " : ""}a${some().join("")}`;
const reference = () => some().join("") || " ";

/** The reading a plain person would check against, written apart from the code's. */
const collapsed = (text: string) => text.toLowerCase().split(/\s+/).join(" ");
const fitting = (names: string[], wanted: string) =>
  collapsed(wanted) === " " || wanted === ""
    ? []
    : names.flatMap((each, i) => (collapsed(each).includes(collapsed(wanted)) ? [i] : []));

it("holding takes exactly those a plain reading fits", () => {
  for (let round = 0; round < 5_000; round++) {
    const names = [name(), name(), name()].map((each) => each.toLowerCase());
    const wanted = reference().toLowerCase();

    expect(
      holding(names, wanted, (each) => each),
      JSON.stringify({ names, wanted }),
    ).toEqual(fitting(names, wanted).map((i) => names[i]));
  }
});

type Blocks = TripPlan["itinerary"]["sections"][number]["blocks"];
const line = (value: string) => ({ ops: [{ insert: `${value}\n` }] });

/** Puts three items of `names` in the trip, with the ids 0 to 2 above `FIRST`. */
const FIRST = 900;
const REMOVERS: [
  tool: string,
  argument: string,
  put: (trip: TripPlan, names: string[]) => void,
  left: (trip: TripPlan) => number[],
  more?: Record<string, unknown>,
][] = [
  [
    "wanderlog_remove_note",
    "text",
    (trip, names) => {
      must(trip.itinerary.sections[S.sights]).blocks = names.map((value, i) => ({
        id: FIRST + i,
        type: "note",
        text: line(value),
      }));
    },
    (trip) => must(trip.itinerary.sections[S.sights]).blocks.map((block) => block.id),
  ],
  [
    "wanderlog_remove_expense",
    "description",
    (trip, names) => {
      const budget = must(trip.itinerary.budget);
      const [expense] = must(budget.expenses);
      budget.expenses = names.map((description, i) => ({
        ...must(expense),
        id: FIRST + i,
        description,
      }));
    },
    (trip) => must(must(trip.itinerary.budget).expenses).map((expense) => expense.id),
  ],
  [
    "wanderlog_remove_journal",
    "title",
    (trip, names) => {
      const journal = must(trip.itinerary.journal);
      const [stop] = must(journal.stops);
      journal.stops = names.map((title, i) => ({ ...must(stop), id: FIRST + i, title }));
    },
    (trip) => must(must(trip.itinerary.journal).stops).map((stop) => stop.id),
  ],
  [
    "wanderlog_set_checklist_item",
    "item",
    (trip, names) => {
      must(trip.itinerary.sections[S.sights]).blocks = [
        {
          id: 800,
          type: "checklist",
          title: "List",
          items: names.map((value, i) => ({ id: FIRST + i, checked: false, text: line(value) })),
        },
      ] as unknown as Blocks;
    },
    (trip) =>
      (must(trip.itinerary.sections[S.sights]).blocks[0] as { items: { id: number }[] }).items.map(
        (item) => item.id,
      ),
    { remove: true },
  ],
];

describe.each(REMOVERS)("%s by random names", (tool, argument, put, left, more) => {
  it("removes only what alone fits the reference", { timeout: 60_000 }, async () => {
    let removed = 0;
    for (let round = 0; round < 300; round++) {
      // Item text is trimmed before it is matched
      const stored = [name(), name(), name()];
      const names = tool.endsWith("item") ? stored.map((each) => each.trim()) : stored;
      // Notes and items end in the line break they are stored with
      const read = tool.endsWith("note") ? names.map((each) => `${each}\n`) : names;
      const wanted = reference();
      const trip = lisbonTrip();
      // The fixture's own notes and checklists would fit some references too
      for (const section of trip.itinerary.sections) {
        section.blocks = section.blocks.filter((b) => b.type !== "note" && b.type !== "checklist");
      }
      put(trip, names);
      const w = await toolWorld(trip);

      await w.call(tool, { trip_key: KEY, [argument]: wanted, ...more });
      const after = w.fake.trip(KEY);
      // Hundreds of open sockets would use up the machine's ports
      await w.close();

      const fits = fitting(read, wanted);
      const gone = [0, 1, 2].filter((i) => !left(after).includes(FIRST + i));
      expect(gone, JSON.stringify({ names, wanted })).toEqual(fits.length === 1 ? fits : []);
      removed += gone.length;
      await w.close();
    }
    // Or the rounds prove little
    expect(removed).toBeGreaterThan(5);
  });
});

/** A list is named whole, its spacing and case aside. */
const named = (heading: string) => collapsed(heading).trim() || "(untitled)";

describe("wanderlog_delete_section by random names", () => {
  it(
    "removes only the one list so named, and a filled one only by force",
    { timeout: 60_000 },
    async () => {
      let removed = 0;
      let kept = 0;
      const heading = () =>
        must(["", " ", "a", "A ", "a  b", "a\nb", "b", "(untitled)"][random(8)]);
      for (let round = 0; round < 300; round++) {
        const headings = [heading(), heading(), heading()];
        const filled = headings.map(() => random(2) === 0);
        const wanted = must([...headings, heading(), " a b "][random(5)]);
        const force = random(2) === 0;
        const trip = lisbonTrip();
        const { sections } = trip.itinerary;
        const lists = headings.map((each, i) => ({
          ...structuredClone(must(sections[S.sights])),
          id: FIRST + i,
          heading: each,
          blocks: filled[i] ? [{ id: 700 + i, type: "note", text: line("x") }] : [],
        }));
        sections.splice(S.food, 2, ...lists);
        const w = await toolWorld(trip);

        await w.call("wanderlog_delete_section", {
          trip_key: KEY,
          section: wanted || " ",
          ...(force ? { force } : {}),
        });

        // Blank names nothing, though it is how an unnamed list is stored
        const blank = collapsed(wanted).trim() === "";
        let fits = blank
          ? []
          : headings.flatMap((each, i) => (named(each) === named(wanted) ? [i] : []));
        // An empty list without a heading counts only where nothing else is shown that way
        const passedOver = (i: number) => collapsed(headings[i] ?? "").trim() === "" && !filled[i];
        if (named(wanted) === "(untitled)" && fits.some((i) => !passedOver(i))) {
          fits = fits.filter((i) => !passedOver(i));
        }
        const [only] = fits;
        const due = fits.length === 1 && only !== undefined && (force || !filled[only]);
        const left = w.fake.trip(KEY).itinerary.sections.map((section) => section.id);
        const gone = [0, 1, 2].filter((i) => !left.includes(FIRST + i));
        expect(gone, JSON.stringify({ headings, filled, wanted, force })).toEqual(due ? fits : []);
        removed += gone.length;
        if (fits.length === 1 && !due) kept++;
        await w.close();
      }
      // Or the rounds prove little
      expect(removed).toBeGreaterThan(5);
      expect(kept).toBeGreaterThan(5);
    },
  );
});
