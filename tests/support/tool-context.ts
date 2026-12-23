// An AppContext for calling one tool handler directly: the trip cache is a single in-memory
// snapshot and every submitted op is checked as the server would, then recorded. Tests that need
// the real transport use harness.ts.
// Unlike the real cache: getEntry returns the same entry even after invalidate (which is
// only recorded), and entry.version never moves.
// A refused op reaches the test as a tool error with `submitted` still empty, so a refusal test must
// compare the whole message: "is an error, nothing sent" is also true of an op the server refused.
import type { AppContext } from "../../src/context.ts";
import { WanderlogError } from "../../src/errors.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { ToolResult } from "../../src/tools/tool-result.ts";
import type { Geo, PlaceData, TripPlan } from "../../src/types.ts";
import { applyStrict } from "./json0-document.ts";
import { must } from "./must.ts";

export interface ContextOptions {
  /** What the cache looks like after a submit; by default the ops are applied faithfully. */
  apply?: (snapshot: TripPlan, ops: Json0Op[]) => TripPlan;
  /** The cache as seen by the second and later reads (someone else edited meanwhile). */
  later?: TripPlan;
  geos?: Geo[];
  rest?: Record<string, unknown>;
  signedIn?: boolean;
}

export interface ToolContext {
  ctx: AppContext;
  /** The ops of each submit, in order. */
  submitted: Json0Op[][];
  snapshot: () => TripPlan;
  /** Trip keys whose cache entry was thrown away. */
  invalidated: string[];
}

export function toolContext(trip: TripPlan, options: ContextOptions = {}): ToolContext {
  const apply = options.apply ?? applyOp;
  const entry = { snapshot: structuredClone(trip), version: 1, geos: options.geos ?? [] };
  const submitted: Json0Op[][] = [];
  const invalidated: string[] = [];
  let reads = 0;
  const client = {
    isSubscribed: true,
    version: 1,
    submit(ops: Json0Op[]) {
      // The real client's own refusal
      if (ops.length === 0) {
        throw new WanderlogError("Cannot submit an empty op array", "empty_op");
      }
      // Throws on an op the server would refuse, whatever `apply` does with it
      applyStrict(
        entry.snapshot,
        ops.map((op) => ({ ...op })),
      );
      submitted.push(structuredClone(ops));
      return Promise.resolve();
    },
  };
  const ctx = {
    ...(options.signedIn === false ? {} : { userId: 4242 }),
    rest: options.rest ?? {},
    pool: { get: () => client },
    tripCache: {
      getEntry: () => {
        if (++reads > 1 && options.later) entry.snapshot = structuredClone(options.later);
        return Promise.resolve(entry);
      },
      get: () => Promise.resolve(entry.snapshot),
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

/** A `rest` for the place-search tools, and the requests it received. */
export function placeSearch(options: {
  /** The places the search finds, best first. Details are looked up among them. */
  found: PlaceData[];
  photos?: string[];
}) {
  const requests: [string, unknown][] = [];
  const rest = {
    searchPlacesAutocomplete: (args: unknown) => {
      requests.push(["search", args]);
      return Promise.resolve(
        options.found.map((p) => ({ place_id: p.place_id, description: p.name })),
      );
    },
    getPlaceDetails: (id: string) => {
      requests.push(["details", id]);
      return Promise.resolve(must(options.found.find((p) => p.place_id === id)));
    },
    getPlacePhotos: (detail: unknown) => {
      requests.push(["photos", detail]);
      return Promise.resolve(options.photos ?? []);
    },
  };
  return { rest, requests };
}

/** The whole reply, as an agent reads it. */
export const reply = (result: ToolResult): { text: string; isError: boolean } => ({
  text: result.content.map((part) => part.text).join("\n"),
  isError: result.isError === true,
});

export const success = (text: string) => ({ text, isError: false });
export const failure = (text: string) => ({ text, isError: true });
