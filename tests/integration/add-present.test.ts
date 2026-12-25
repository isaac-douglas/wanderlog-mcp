import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WanderlogError } from "../../src/errors.ts";
import { addNote } from "../../src/tools/add-note.ts";
import { addSection } from "../../src/tools/add-section.ts";
import { ShareDBClient } from "../../src/transport/sharedb.ts";
import type { Section, TripPlan } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

/**
 * A second client removes a day, and a list, after the tool has built its add and before that
 * add arrives, so that Wanderlog has to transform it. The order is certain, not raced: the
 * removal is acknowledged first and the add is then sent at the version it was written for.
 * What Wanderlog does with it is logged in an `add-present` line, which must never hold a key,
 * an id or a server's message. Asserted is only that the reply agrees with a fresh read.
 */
let session: LiveSession | undefined;
let tripKey = "";

beforeAll(async () => {
  session = await openLiveSession();
  tripKey = await session.createTrip({
    label: "add-present",
    destination: "Lisbon",
    start: "2099-01-01",
    end: "2099-01-03",
  });
});

afterAll(async () => {
  await session?.close();
});

/** The server's copy, not ours, once it shows the removal. */
async function freshRead(removed: number | undefined): Promise<TripPlan> {
  const { ctx } = must(session);
  for (let attempt = 0; ; attempt++) {
    ctx.tripCache.clear();
    ctx.pool.closeAll();
    const trip = await ctx.tripCache.get(tripKey);
    if (!trip.itinerary.sections.some((s) => s.id === removed) || attempt >= 4) return trip;
    await sleep(2_000);
  }
}

async function addAsItGoes(
  what: "day" | "list",
  args: { day?: string; section?: string },
  matches: (section: Section) => boolean,
): Promise<void> {
  const live = must(session);
  const { ctx } = live;
  const marker = `add-present ${what}`;
  await ctx.tripCache.get(tripKey);

  live.assertOwned(tripKey);
  const other = new ShareDBClient(ctx.config, tripKey);
  const server: { said?: string; writtenFor?: number; removedAt?: number } = {};
  let removed: number | undefined;
  try {
    const { sections } = (await other.subscribe()).itinerary;
    const index = sections.findIndex(matches);
    const doomed = must(sections[index]);
    removed = doomed.id;

    const client = ctx.pool.get(tripKey);
    const submit = client.submit.bind(client);
    client.submit = async (...sent) => {
      client.submit = submit;
      await other.submit([{ p: ["itinerary", "sections", index], ld: doomed }]);
      [server.writtenFor, server.removedAt] = [must(sent[1]), other.version];
      try {
        // `sent` names the version the add was written for, from before the removal
        await submit(...sent);
        server.said = "acknowledged";
      } catch (err) {
        server.said = `refused (${err instanceof WanderlogError ? err.code : "unknown"})`;
        throw err;
      }
    };

    const result = await addNote(ctx, { trip_key: tripKey, text: marker, ...args });
    const reply = must(result.content[0]).text;
    const trip = await freshRead(removed);
    const copies = trip.itinerary.sections
      .flatMap((s) => s.blocks)
      .filter((b) => b.type === "note" && JSON.stringify(b).includes(marker)).length;
    const notAdded = /was not added|did not save/.test(reply);
    const answer = !result.isError ? "added" : notAdded ? "not added" : "not confirmed";
    console.log(
      `add-present (${what}): the server ${server.said ?? "was not sent the add"}; the note is ${
        copies === 0 ? "not in the trip" : "in the trip"
      }; the tool answered "${answer}"`,
    );

    expect(server.said).toBeDefined();
    // The add was written for the trip as it was before the removal
    expect(server.writtenFor).toBeLessThan(must(server.removedAt));
    expect(trip.itinerary.sections.map((s) => s.id)).not.toContain(removed);
    expect(copies).toBeLessThanOrEqual(1);
    if (answer === "added") {
      // Where it was to go is gone, so the reply has to say where it is instead
      expect(copies).toBe(1);
      expect(reply).toContain("Someone moved it to");
    }
    if (answer === "not added") expect(copies).toBe(0);
  } finally {
    other.close();
  }
}

it("says what became of a note added to a day as the day is removed", async () => {
  await addAsItGoes("day", { day: "day 2" }, (s) => s.date === "2099-01-02");
}, 60_000);

it("says what became of a note added to a list as the list is removed", async () => {
  const { ctx } = must(session);
  const made = await addSection(ctx, { trip_key: tripKey, heading: "Doomed" });
  expect(made.isError, made.content[0]?.text).toBeFalsy();
  await addAsItGoes("list", { section: "Doomed" }, (s) => s.heading === "Doomed");
}, 60_000);
