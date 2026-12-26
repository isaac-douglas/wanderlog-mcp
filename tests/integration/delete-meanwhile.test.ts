import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addSection } from "../../src/tools/add-section.ts";
import { deleteSection } from "../../src/tools/delete-section.ts";
import { buildNoteBlock } from "../../src/tools/shared.ts";
import { ShareDBClient } from "../../src/transport/sharedb.ts";
import type { TripPlan } from "../../src/types.ts";
import { openLiveSession, type LiveSession } from "../support/live.ts";
import { must } from "../support/must.ts";

/**
 * A second client puts a note into a list after delete_section has built its delete and before
 * that delete arrives, so the note goes with the list. The order is certain, not raced: the
 * note is acknowledged first and the delete is then sent at the version it was written for.
 * The tool can only name the note where Wanderlog's log entries carry their ops, which the
 * `delete-meanwhile` line logs; it must never hold a key, an id or a server's message.
 * Asserted is that the reply agrees with a fresh read.
 */
let session: LiveSession | undefined;
let tripKey = "";

beforeAll(async () => {
  session = await openLiveSession();
  tripKey = await session.createTrip({
    label: "delete-meanwhile",
    destination: "Lisbon",
    start: "2099-01-01",
    end: "2099-01-02",
  });
});

afterAll(async () => {
  await session?.close();
});

/** The server's copy, not ours, once it shows the removal. */
async function freshRead(removed: number): Promise<TripPlan> {
  const { ctx } = must(session);
  for (let attempt = 0; ; attempt++) {
    ctx.tripCache.clear();
    ctx.pool.closeAll();
    const trip = await ctx.tripCache.get(tripKey);
    if (!trip.itinerary.sections.some((s) => s.id === removed) || attempt >= 4) return trip;
    await sleep(2_000);
  }
}

it("says what became of a note added to a list as the list is deleted", async () => {
  const live = must(session);
  const { ctx } = live;
  const marker = "delete-meanwhile note";
  const made = await addSection(ctx, { trip_key: tripKey, heading: "Doomed" });
  expect(made.isError, made.content[0]?.text).toBeFalsy();
  await ctx.tripCache.get(tripKey);

  live.assertOwned(tripKey);
  const other = new ShareDBClient(ctx.config, tripKey);
  try {
    const { sections } = (await other.subscribe()).itinerary;
    const index = sections.findIndex((s) => s.heading === "Doomed");
    const doomed = must(sections[index]).id;
    const versions: { writtenFor?: number; added?: number } = {};
    let carried = "the log could not be read";
    const ops = { allCarried: false };

    const client = ctx.pool.get(tripKey);
    const submit = client.submit.bind(client);
    client.submit = async (...sent) => {
      client.submit = submit;
      const block = buildNoteBlock(must(ctx.userId), marker);
      await other.submit([{ p: ["itinerary", "sections", index, "blocks", 0], li: block }]);
      [versions.writtenFor, versions.added] = [must(sent[1]), other.version];
      // `sent` names the version the delete was written for, from before the note
      await submit(...sent);
      const log = await client.fetchLog(versions.writtenFor);
      if (Array.isArray(log)) {
        const withOps = log.filter((entry) => Array.isArray(entry.op)).length;
        ops.allCarried = withOps === log.length;
        carried = `${String(withOps)} of ${String(log.length)} log entries carry their ops`;
      }
    };

    const result = await deleteSection(ctx, { trip_key: tripKey, section: "Doomed" });
    const reply = must(result.content[0]).text;
    const trip = await freshRead(doomed);
    const kept = JSON.stringify(trip.itinerary.sections).includes(marker);
    const named = reply.includes(`Someone added a note "${marker}"`);
    console.log(
      `delete-meanwhile: ${carried}; the note is ${kept ? "in the trip" : "not in the trip"}; ` +
        `the reply ${named ? "names" : "does not name"} it`,
    );

    // The delete was written for the trip as it was before the note
    expect(versions.writtenFor).toBeLessThan(must(versions.added));
    expect(result.isError, reply).toBeFalsy();
    expect(reply).toContain('Deleted section "Doomed"');
    expect(trip.itinerary.sections.map((s) => s.id)).not.toContain(doomed);
    expect(kept).toBe(false);
    if (ops.allCarried) expect(named, reply).toBe(true);
  } finally {
    other.close();
  }
}, 60_000);
