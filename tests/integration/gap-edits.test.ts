import { afterAll, beforeAll, expect, it } from "vitest";
import { createContext } from "../../src/context.ts";
import { addChecklist } from "../../src/tools/add-checklist.ts";
import { addFlight } from "../../src/tools/add-flight.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addPlace } from "../../src/tools/add-place.ts";
import { annotatePlace } from "../../src/tools/annotate-place.ts";
import { editNote } from "../../src/tools/edit-note.ts";
import { getTrip } from "../../src/tools/get-trip.ts";
import { searchPlaces } from "../../src/tools/search-places.ts";
import { setChecklistItem } from "../../src/tools/set-checklist-item.ts";
import type { ToolResult } from "../../src/tools/tool-result.ts";
import { deltaOps, deltaPlainText, deltaToMarkdown } from "../../src/rich-text.ts";
import { isChecklistBlock, isPlaceBlock, type Section } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

/** Editing complaints, each on its own day of one throwaway trip. */
let session: LiveSession | undefined;
let tripKey = "";

beforeAll(async () => {
  session = await openLiveSession();
  tripKey = await session.createTrip({
    label: "gap-edits",
    destination: "Lisbon",
    start: "2099-02-01",
    end: "2099-02-07",
  });
});

afterAll(async () => {
  await session?.close();
});

const context = () => must(session).ctx;
const ok = (result: ToolResult): string => {
  const text = must(result.content[0]).text;
  expect(result.isError, text).toBeFalsy();
  return text;
};
/** The server's copy of a day, not ours. */
async function served(day: number): Promise<Section> {
  const ctx = context();
  ctx.tripCache.clear();
  ctx.pool.closeAll();
  const { sections } = (await ctx.tripCache.get(tripKey)).itinerary;
  return must(sections.find((s) => s.date === `2099-02-0${String(day)}`));
}
const itemsOf = (section: Section) =>
  section.blocks.flatMap((block) => (isChecklistBlock(block) ? block.items : []));
const textsOf = (section: Section) =>
  itemsOf(section).map((item) => deltaPlainText(item.text).trim());
const notesOf = (section: Section) =>
  section.blocks.flatMap((block) =>
    block.type === "note" || isPlaceBlock(block)
      ? [deltaToMarkdown((block as { text?: Parameters<typeof deltaToMarkdown>[0] }).text).trim()]
      : [],
  );

it("edits a note across a link and a paragraph break, and keeps its links", async () => {
  const ctx = context();
  const edit = async (old_text: string, new_text: string) =>
    ok(await editNote(ctx, { trip_key: tripKey, old_text, new_text, day: "day 1" }));
  ok(
    await addNote(ctx, {
      trip_key: tripKey,
      text: "See https://example.com for details\n\nSecond paragraph",
      day: "day 1",
    }),
  );
  await edit("example.com for details\n\nSecond", "example.com for times\n\nThird");
  expect(notesOf(await served(1))).toEqual([
    "See https://example.com for times\n\nThird paragraph",
  ]);

  await edit("https://example.com", "https://example.org/new");
  expect(notesOf(await served(1))).toEqual([
    "See https://example.org/new for times\n\nThird paragraph",
  ]);

  const same = await edit("Third paragraph", "Third paragraph");
  expect(same).toMatch(/^Nothing changed/);
  expect(await edit("paragraph", "and last paragraph")).toContain("Third and last paragraph");
}, 90_000);

it("links a bare URL in a place's note and in a checklist item", async () => {
  const ctx = context();
  ok(await addPlace(ctx, { trip_key: tripKey, place: "Belém Tower", day: "day 2" }));
  ok(
    await annotatePlace(ctx, { trip_key: tripKey, place: "Belém", note: "https://example.com/a" }),
  );
  ok(
    await addChecklist(ctx, { trip_key: tripKey, items: ["https://example.com/b"], day: "day 2" }),
  );

  const day = await served(2);
  const stored = [
    ...day.blocks.flatMap((block) => (isPlaceBlock(block) ? [block.text] : [])),
    ...itemsOf(day).map((item) => item.text),
  ];
  const links = stored.flatMap((text) =>
    deltaOps(text).flatMap((op) => {
      const link: unknown = op.attributes?.["link"];
      return typeof link === "string" ? [link] : [];
    }),
  );
  expect(links).toEqual(["https://example.com/a", "https://example.com/b"]);
}, 60_000);

it("edits several checklist items in turn without doubling any text, and ticks one", async () => {
  const ctx = context();
  const items = ["Visa form", "Vaccine record", "Bus booking", "Dinner table"];
  ok(await addChecklist(ctx, { trip_key: tripKey, items, day: "day 3" }));
  const edit = async (old_text: string, new_text: string) =>
    ok(await editNote(ctx, { trip_key: tripKey, old_text, new_text, day: "day 3" }));
  for (const item of items) await edit(item, `${item} (sent today)`);
  expect(textsOf(await served(3))).toEqual(items.map((item) => `${item} (sent today)`));
  for (const item of items) await edit(`${item} (sent today)`, `${item} (done)`);
  expect(textsOf(await served(3))).toEqual(items.map((item) => `${item} (done)`));

  for (const checked of [true, false]) {
    ok(
      await setChecklistItem(ctx, {
        trip_key: tripKey,
        item: "Bus booking",
        checked,
        day: "day 3",
      }),
    );
    expect(itemsOf(await served(3)).map((item) => item.checked === true)).toEqual([
      false,
      false,
      checked,
      false,
    ]);
  }
}, 120_000);

it("gives long text back whole in the detailed view", async () => {
  const ctx = context();
  const long = `${"word ".repeat(600)}END`;
  ok(await addNote(ctx, { trip_key: tripKey, text: long, day: "day 4" }));
  ok(await addChecklist(ctx, { trip_key: tripKey, items: [long], day: "day 4" }));
  ctx.tripCache.clear();
  ctx.pool.closeAll();

  const text = ok(
    await getTrip(ctx, { trip_key: tripKey, day: "day 4", response_format: "detailed" }),
  );
  expect(text.split(long)).toHaveLength(3);
}, 60_000);

it("shows another client's edits once each, and nothing empty", async () => {
  const ctx = context();
  ok(await addNote(ctx, { trip_key: tripKey, text: "First line", day: "day 5" }));
  ok(await addChecklist(ctx, { trip_key: tripKey, items: ["Umbrella"], day: "day 5" }));
  const read = async () =>
    ok(await getTrip(ctx, { trip_key: tripKey, day: "day 5", response_format: "detailed" }));
  await read();

  // A second client, as an open browser tab is one. It has no guard of its own
  must(session).assertOwned(tripKey);
  const other = createContext();
  other.userId = must(session).user.id;
  try {
    for (const [old_text, new_text] of [
      ["First line", "First line, then more"],
      ["Umbrella", "Umbrella and hat"],
    ] as const) {
      ok(await editNote(other, { trip_key: tripKey, old_text, new_text, day: "day 5" }));
    }
    ok(await addNote(other, { trip_key: tripKey, text: "Added elsewhere", day: "day 5" }));
  } finally {
    other.tripCache.clear();
    other.pool.closeAll();
  }

  // The other client's ops take a moment to arrive
  await expect.poll(read, { timeout: 15_000 }).toContain("Added elsewhere");
  const text = await read();
  for (const words of ["First line, then more", "Umbrella and hat", "Added elsewhere"]) {
    expect(text.split(words)).toHaveLength(2);
  }
  expect(text).not.toContain("(empty)");
}, 90_000);

it("writes after the subscription it was read on has closed", async () => {
  const ctx = context();
  ok(await getTrip(ctx, { trip_key: tripKey }));
  ctx.pool.closeAll();
  ok(await addNote(ctx, { trip_key: tripKey, text: "After the drop", day: "day 6" }));
  expect(notesOf(await served(6))).toEqual(["After the drop"]);
}, 60_000);

it("adds a place at a position, and tells a list's copy of it from a day's", async () => {
  const ctx = context();
  const name = "Torre de Belém";
  ok(await addNote(ctx, { trip_key: tripKey, text: "Lunch after", day: "day 7" }));
  ok(await addPlace(ctx, { trip_key: tripKey, place: name, day: "day 7", position: "first" }));
  expect((await served(7)).blocks.map((b) => b.type)).toEqual(["place", "note"]);

  // By its place_id, in the default list too
  const found = ok(
    await searchPlaces(ctx, { trip_key: tripKey, query: name, response_format: "detailed" }),
  );
  const place_id = must(/place_id: (\S+)/.exec(found)?.[1]);
  ok(await addPlace(ctx, { trip_key: tripKey, place_id }));
  const shown = must(
    (await served(7)).blocks.flatMap((b) => (isPlaceBlock(b) ? [b.place.name] : []))[0],
  );

  const unclear = await annotatePlace(ctx, { trip_key: tripKey, place: shown, note: "Which?" });
  expect(unclear.isError, unclear.content[0]?.text).toBe(true);
  ok(await annotatePlace(ctx, { trip_key: tripKey, place: `${shown} on day 7`, note: "This one" }));
  expect(notesOf(await served(7))).toEqual(["This one", "Lunch after"]);
}, 90_000);

it("adds a flight to the Flights section", async () => {
  const ctx = context();
  ok(
    await addFlight(ctx, {
      trip_key: tripKey,
      airline: "TP",
      flight_number: "1930",
      depart_airport: "LIS",
      depart_date: "2099-02-01",
      depart_time: "09:00",
      arrive_airport: "OPO",
      arrive_date: "2099-02-01",
      arrive_time: "10:00",
    }),
  );
  ctx.tripCache.clear();
  ctx.pool.closeAll();
  const { sections } = (await ctx.tripCache.get(tripKey)).itinerary;
  const flights = sections.filter((s) => s.type === "flights").flatMap((s) => s.blocks);
  expect(flights.map((b) => b.type)).toEqual(["flight"]);
  const text = ok(await getTrip(ctx, { trip_key: tripKey }));
  expect(text).toMatch(/TP 1930 · .*\(LIS\) → .*\(OPO\)/);
}, 60_000);
