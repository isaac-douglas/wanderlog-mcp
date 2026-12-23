import { describe, expect, it } from "vitest";
import { startWorld, type World } from "../../support/harness.ts";
import { KEY, lisbonTrip } from "../../support/trips.ts";
import type { TripPlan } from "../../../src/types.ts";
import { OFFERS, PARAM_CASES, type ParamCase } from "./param-cases.ts";
import { seed, TOOL_CASES } from "./tool-cases.ts";
import { must } from "../../support/must.ts";
import type { JsonReply } from "./param-cases.ts";

/** TOOL_CASES (asserted in tools.test.ts) and PARAM_CASES, as one list of successful calls. */
const CALLS: ParamCase[] = [
  ...Object.entries(TOOL_CASES).map(([tool, c]) => ({ tool, args: c.args, reply: c.reply })),
  ...PARAM_CASES,
];

async function inputSchemas() {
  const world = await startWorld();
  const { tools } = await world.client.listTools();
  return new Map(
    tools.map((tool) => [
      tool.name,
      {
        all: Object.keys(tool.inputSchema.properties ?? {}),
        required: tool.inputSchema.required ?? [],
      },
    ]),
  );
}

async function run(c: ParamCase, args: Record<string, unknown>) {
  const world = await startWorld((c.trip ?? lisbonTrip)());
  seed(world);
  if (c.tool === "wanderlog_search_hotels" && c.name) {
    world.fake.lodgingPages = [{ isComplete: true, offers: OFFERS }];
  }
  const result = await world.call(c.tool, args);
  return { world, result };
}

/** Everything a row asserts, with what differs between identical runs blanked out. */
function outcome(c: ParamCase, world: World, result: { text: string; isError: boolean }) {
  const text = result.text.replace(/127\.0\.0\.1:\d+/g, "fake");
  return {
    isError: result.isError,
    reply: c.pick && !result.isError ? c.pick(JSON.parse(text) as JsonReply) : text,
    trips: JSON.stringify(
      [...world.fake.trips.values()].map((trip) => trip.doc),
      (key, value: unknown) => (key === "id" && typeof value === "number" ? 0 : value),
    ),
    sent: c.sent?.read(world),
  };
}

it("every parameter of every tool is used by a successful call", async () => {
  const unused = [...(await inputSchemas())].flatMap(([tool, schema]) => {
    const used = new Set(CALLS.filter((c) => c.tool === tool).flatMap((c) => Object.keys(c.args)));
    return schema.all.filter((name) => !used.has(name)).map((name) => `${tool}.${name}`);
  });
  expect(unused).toEqual([]);
});

const rows = PARAM_CASES.map((c) => [`${c.tool} ${c.name ?? ""}`, c] as const);

it.each(rows)("%s does what its parameters say", async (_name, c) => {
  const before: TripPlan = (c.trip ?? lisbonTrip)();
  const { world, result } = await run(c, c.args);

  expect(result.isError, result.text).toBe(false);
  expect(c.pick ? c.pick(JSON.parse(result.text) as JsonReply) : result.text).toEqual(c.reply);
  if (c.sent) expect(c.sent.read(world)).toEqual(c.sent.expected);
  world.expectTrip(before, c.change);
  if (c.change) await world.expectInSync(KEY);
});

// Proves the assertions above (and in tools.test.ts) depend on each optional argument.
describe("leaving an optional argument out changes what is asserted", () => {
  const variants = CALLS.map((c) => [`${c.tool} ${c.name ?? ""}`, c] as const);

  it.each(variants)("%s", async (_name, c) => {
    const { required } = must((await inputSchemas()).get(c.tool));
    const optional = Object.keys(c.args).filter((name) => !required.includes(name));
    if (optional.length === 0) return;
    const full = await run(c, c.args);
    const baseline = outcome(c, full.world, full.result);

    const ineffective: string[] = [];
    for (const name of optional) {
      const rest = Object.fromEntries(Object.entries(c.args).filter(([key]) => key !== name));
      const { world, result } = await run(c, rest);
      // Calls that now fail on the server side are the point, not a fault of the test.
      world.expectAnyProblem();
      const other = outcome(c, world, result);
      if (JSON.stringify(other) === JSON.stringify(baseline)) ineffective.push(name);
    }
    expect(ineffective).toEqual([]);
  });
});
