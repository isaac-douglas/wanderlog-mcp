import { startWorld, type World } from "./harness.ts";
import { CATALOG, LISBON, lisbonTrip } from "./trips.ts";
import type { Json0Op } from "../../src/ot/apply.ts";
import type { Block, TripPlan } from "../../src/types.ts";

export type ToolWorld = World & { before: TripPlan };

/** The real server over a fake holding `trip`, with the catalogue searchable. */
export async function toolWorld(trip: TripPlan = lisbonTrip()): Promise<ToolWorld> {
  const w = await startWorld({ trip, geos: [LISBON] });
  w.fake.places = CATALOG;
  return Object.assign(w, { before: trip });
}

/** The ops of each frame the server under test sent, in order. */
export const sentOps = (w: World): Json0Op[][] => w.fake.ops.map((op) => op.ops);

export const ok = (text: string) => ({ text, isError: false });
export const failed = (text: string) => ({ text, isError: true });

export const blockPath = (section: number, block: number, ...rest: (string | number)[]) => [
  "itinerary",
  "sections",
  section,
  "blocks",
  block,
  ...rest,
];

export const checklist = (id: number, title: string | undefined, items: string[]): Block => ({
  id,
  type: "checklist",
  ...(title === undefined ? {} : { title }),
  items: items.map((value, i) => ({
    id: id * 100 + i,
    checked: false,
    text: { ops: [{ insert: `${value}\n` }] },
  })),
});
