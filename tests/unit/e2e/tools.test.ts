import { describe, expect, it } from "vitest";
import { startWorld } from "../../support/harness.ts";
import { KEY, lisbonTrip } from "../../support/trips.ts";
import { BASELINE_READ, seed, TOOL_CASES } from "./tool-cases.ts";

async function seededWorld() {
  const world = await startWorld(lisbonTrip());
  seed(world);
  return world;
}

const detailed = { trip_key: KEY, response_format: "detailed" };

function edited(read: string, edits: [string, string][]): string {
  return edits.reduce((result, [from, to]) => {
    expect(result, "the expected edit must apply to the baseline").toContain(from);
    return result.replace(from, () => to);
  }, read);
}

it("reads the untouched fixture as the baseline", async () => {
  const world = await seededWorld();
  expect((await world.call("wanderlog_get_trip", detailed)).text).toBe(BASELINE_READ);
});

it("has an end-to-end case for every registered tool", async () => {
  const world = await startWorld();
  const { tools } = await world.client.listTools();
  expect(Object.keys(TOOL_CASES).sort()).toEqual(tools.map((tool) => tool.name).sort());
});

describe.each(Object.entries(TOOL_CASES))("%s", (tool, c) => {
  it("succeeds, with the reply and server state the model was promised", async () => {
    const world = await seededWorld();
    const expected = world.fake.trip(KEY);

    const result = await world.call(tool, c.args);

    expect(result.isError, result.text).toBe(false);
    const reply: unknown =
      typeof c.reply === "object" && !("asymmetricMatch" in c.reply)
        ? JSON.parse(result.text)
        : result.text;
    expect(reply).toEqual(c.reply);
    await c.check?.(world);
    if (!world.fake.trips.has(KEY)) return;

    world.expectTrip(expected, c.change);
    expect(world.fake.ops.filter((op) => !op.accepted)).toEqual([]);
    if (!c.change) {
      expect(world.fake.ops).toEqual([]);
      return;
    }
    expect(world.fake.ops.length).toBeGreaterThan(0);
    await world.expectInSync(KEY);

    expect(await world.call("wanderlog_get_trip", detailed)).toEqual({
      isError: false,
      text: edited(BASELINE_READ, c.reads ?? []),
    });
    if (c.also) {
      expect(await world.call(c.also.tool, { trip_key: KEY })).toEqual({
        isError: false,
        text: c.also.reply,
      });
    }
  });

  it("fails cleanly and changes nothing", async () => {
    const world = await seededWorld();
    const before = world.fake.trip(KEY);
    if (c.fails.problem) world.expectProblem(c.fails.problem);

    const result = await world.call(tool, c.fails.args);

    expect(result.isError, result.text).toBe(true);
    if (typeof c.fails.reply === "string") expect(result.text).toBe(c.fails.reply);
    else expect(result.text).toMatch(c.fails.reply);
    world.expectTrip(before);
    expect(world.fake.ops).toEqual([]);
    expect(world.fake.deletedTrips).toEqual([]);
  });
});
