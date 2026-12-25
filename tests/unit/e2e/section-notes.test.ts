import { describe, expect, it } from "vitest";
import { startWorld, type World } from "../../support/harness.ts";
import { must } from "../../support/must.ts";
import { KEY, lisbonTrip, S, text } from "../../support/trips.ts";

const call = (w: World, tool: string, args: Record<string, unknown>) =>
  w.call(tool, { trip_key: KEY, ...args });

const section = (w: World, index: number) =>
  must(must(w.fake.trips.get(KEY)).doc.itinerary.sections[index]);

/** A trip where Food and day 2 already have a note. */
const noted = () => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.food]).text = text("Old food\n");
  must(trip.itinerary.sections[S.day2]).text = text("Old day\n");
  return trip;
};

describe("a list's or day's own note", () => {
  it.each<[string, Record<string, unknown>, number]>([
    ["wanderlog_update_section", { section: "Food" }, S.food],
    ["wanderlog_rename_day", { day: "day 2" }, S.day2],
  ])("%s replaces, repeats and clears it", async (tool, ref, index) => {
    const w = await startWorld(noted());

    const replaced = await call(w, tool, { ...ref, note: "**New**" });
    expect(replaced.text).toContain('Its note now reads: "New"');
    expect(section(w, index).text).toEqual({
      ops: [{ insert: "New", attributes: { bold: true } }, { insert: "\n" }],
    });

    const sent = w.fake.ops.length;
    expect((await call(w, tool, { ...ref, note: "**New**" })).text).toContain(
      "already reads that way",
    );
    expect(w.fake.ops).toHaveLength(sent);

    expect((await call(w, tool, { ...ref, note: "" })).text).toContain("Its note is now empty.");
    expect(section(w, index).text).toEqual(text("\n"));
    await w.expectInSync(KEY);
  });

  it.each(["Notes", "Places to visit", "Flights"])("can be set on %s", async (name) => {
    const w = await startWorld(lisbonTrip());

    const result = await call(w, "wanderlog_update_section", { section: name, note: "Hi" });

    expect(result.text).toContain('Its note now reads: "Hi"');
  });

  it("does nothing when an absent note is cleared", async () => {
    const w = await startWorld(lisbonTrip());

    await call(w, "wanderlog_update_section", { section: "Food", note: "" });

    expect(w.fake.ops).toEqual([]);
  });

  it("replaces a note stored as null", async () => {
    const trip = lisbonTrip();
    Object.assign(must(trip.itinerary.sections[S.food]), { text: null });
    const w = await startWorld(trip);

    await call(w, "wanderlog_update_section", { section: "Food", note: "Hi" });

    expect(w.fake.ops.map((sent) => sent.ops)).toEqual([
      [{ p: ["itinerary", "sections", S.food, "text"], od: null, oi: text("Hi\n") }],
    ]);
  });

  it("changes a heading and a note together", async () => {
    const w = await startWorld(noted());

    const list = await call(w, "wanderlog_update_section", {
      section: "Food",
      heading: "Eat",
      note: "Cash",
    });
    const day = await call(w, "wanderlog_rename_day", {
      day: "day 2",
      heading: "Sintra",
      note: "Early",
    });

    expect(list.text).toBe(
      'Renamed section "Food" → "Eat" in "Lisbon Getaway". Its note now reads: "Cash"',
    );
    expect(day.text).toBe(
      'Renamed day 2026-05-04 in "Lisbon Getaway": "(auto-generated)" → "Sintra" Its note now reads: "Early"',
    );
    expect(section(w, S.food).heading).toBe("Eat");
  });

  it("merges with a note someone else is typing into", async () => {
    const w = await startWorld(noted());
    w.fake.beforeNextOp(() => {
      w.fake.editAsOtherClient(KEY, [
        {
          p: ["itinerary", "sections", S.food, "text"],
          t: "rich-text",
          o: [{ retain: 8 }, { insert: " theirs" }],
        },
      ]);
    });

    const result = await call(w, "wanderlog_update_section", { section: "Food", note: "Mine" });

    expect(result.text).toContain("theirs");
    expect(result.text).toContain("Mine");
    await w.expectInSync(KEY);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["wanderlog_update_section", { section: "Food" }, "Give 'heading', 'note' or both."],
    ["wanderlog_rename_day", { day: "day 1" }, "Give 'heading', 'note' or both."],
    ["wanderlog_update_section", { section: "Flights", heading: "Air" }, "cannot be renamed"],
    ["wanderlog_update_section", { section: "Food", heading: "Sights" }, "already exists"],
  ])("%s refuses %j", async (tool, args, message) => {
    const w = await startWorld(lisbonTrip());

    expect((await call(w, tool, args)).text).toContain(message);
    expect(w.fake.ops).toEqual([]);
  });

  it.each([{}, { day: "day 2" }, { format: "detailed" }, { day: "day 3" }])(
    "is shown by get_trip %j",
    async (args) => {
      const trip = noted();
      must(trip.itinerary.sections[S.day1]).text = text("First day\n");
      must(trip.itinerary.sections[S.day3]).text = text("Last day\n");
      const w = await startWorld(trip);

      const result = await call(w, "wanderlog_get_trip", args);

      const day = "day" in args ? args.day : undefined;
      expect(result.text).toContain(day === "day 3" ? "Last day" : "Old day");
    },
  );
});

it("sends a named day's note to wanderlog_rename_day", async () => {
  const trip = lisbonTrip();
  must(trip.itinerary.sections[S.day2]).heading = "Sintra";
  const w = await startWorld(trip);

  const result = await call(w, "wanderlog_update_section", { section: "Sintra", note: "x" });

  expect(result.text).toContain(
    "Day sections are changed with wanderlog_rename_day, which also takes 'note'. Nothing was changed.",
  );
  expect(w.fake.ops).toEqual([]);
});

describe("annotating a place with what it already has", () => {
  const annotate = (w: World, args: Record<string, unknown>) =>
    call(w, "wanderlog_annotate_place", { place: "Belem Tower", ...args });
  const same = { note: "Buy tickets online", start_time: "14:00", end_time: "15:00" };

  it.each<[Record<string, unknown>, string]>([
    [same, "note"],
    [{ start_time: "14:00" }, "time"],
    [{ end_time: "15:00" }, "time"],
  ])("sends nothing for %j", async (args, what) => {
    const w = await startWorld(lisbonTrip());

    const result = await annotate(w, args);

    expect(result.text).toBe(
      `Nothing changed: Belem Tower in "Lisbon Getaway" already has that ${what}.`,
    );
    expect(result.isError).toBe(false);
    expect(w.fake.ops).toEqual([]);
  });

  it.each([
    { note: "**Buy** tickets online" },
    { start_time: "13:00" },
    { end_time: "16:00" },
    { ...same, start_time: "13:00" },
    { ...same, end_time: "16:00" },
    { ...same, note: "Other" },
  ])("writes %j", async (args) => {
    const w = await startWorld(lisbonTrip());

    const result = await annotate(w, args);

    expect(result.text).toContain("Updated Belem Tower");
    expect(w.fake.ops.length).toBeGreaterThan(0);
  });
});
