// An AppContext for calling one tool handler directly: the trip cache is a single in-memory
// snapshot and every submitted op is recorded. Tests that need the real transport use harness.ts.
// Unlike the real cache: getEntry returns the same entry even after invalidate (which is only
// recorded), and entry.version never moves.
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { ToolResult } from "../../src/tools/tool-result.ts";
import type { Geo, TripPlan } from "../../src/types.ts";

export interface ToolContext {
  ctx: AppContext;
  /** The ops of each submit, in order. */
  submitted: Json0Op[][];
  snapshot: () => TripPlan;
  /** Trip keys whose cache entry was thrown away. */
  invalidated: string[];
}

export function toolContext(
  trip: TripPlan,
  options: {
    /** What the cache looks like after a submit; by default the ops are applied faithfully. */
    apply?: (snapshot: TripPlan, ops: Json0Op[]) => TripPlan;
    geos?: Geo[];
    rest?: Record<string, unknown>;
    userId?: number;
  } = {},
): ToolContext {
  const apply = options.apply ?? applyOp;
  const entry = { snapshot: structuredClone(trip), version: 1, geos: options.geos ?? [] };
  const submitted: Json0Op[][] = [];
  const invalidated: string[] = [];
  const client = {
    isSubscribed: true,
    version: 1,
    submit(ops: Json0Op[]) {
      submitted.push(structuredClone(ops));
      return Promise.resolve();
    },
  };
  const ctx = {
    userId: options.userId ?? 4242,
    config: {},
    rest: options.rest ?? {},
    pool: { get: () => client },
    tripCache: {
      getEntry: () => Promise.resolve(entry),
      applyLocalOp: (_key: string, ops: Json0Op[]) => {
        entry.snapshot = apply(entry.snapshot, ops);
      },
      invalidate: (key: string) => {
        invalidated.push(key);
      },
    },
  } as unknown as AppContext;
  return { ctx, submitted, snapshot: () => entry.snapshot, invalidated };
}

/** The whole reply, as an agent reads it. */
export const reply = (result: ToolResult): { text: string; isError: boolean } => ({
  text: result.content.map((part) => part.text).join("\n"),
  isError: result.isError === true,
});

export const success = (text: string) => ({ text, isError: false });
export const failure = (text: string) => ({ text, isError: true });
