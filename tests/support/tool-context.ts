// A tool's surroundings without sockets: records what is sent, so a test can assert it exactly and
// can shape the states the fake server cannot (a cache that moved under the tool).
import type { AppContext } from "../../src/context.ts";
import { applyOp, type Json0Op } from "../../src/ot/apply.ts";
import type { Geo, PlaceData, TripPlan } from "../../src/types.ts";
import { must } from "./must.ts";

export interface ContextOptions {
  geos?: Geo[];
  /** The places the search finds, best first. Details are looked up among them. */
  found?: PlaceData[];
  photos?: string[];
  /** What the cache holds after a submit; defaults to the ops applied to it. */
  afterSubmit?: (trip: TripPlan, ops: Json0Op[]) => TripPlan;
  /** The cache as seen by the second and later reads (someone else edited meanwhile). */
  later?: TripPlan;
  signedIn?: boolean;
}

export function toolContext(trip: TripPlan, options: ContextOptions = {}) {
  const entry = { snapshot: structuredClone(trip), version: 1, geos: options.geos ?? [] };
  const sent: Json0Op[][] = [];
  const requests: [string, unknown][] = [];
  const found = options.found ?? [];
  let reads = 0;
  const client = {
    isSubscribed: true,
    version: 1,
    submit(ops: Json0Op[]) {
      sent.push(structuredClone(ops));
      return Promise.resolve();
    },
  };
  const ctx = {
    ...(options.signedIn === false ? {} : { userId: 42 }),
    pool: { get: () => client },
    tripCache: {
      getEntry: () => {
        if (++reads > 1 && options.later) entry.snapshot = structuredClone(options.later);
        return Promise.resolve(entry);
      },
      get: () => Promise.resolve(entry.snapshot),
      applyLocalOp: (_key: string, ops: Json0Op[]) => {
        const apply = options.afterSubmit ?? applyOp;
        entry.snapshot = apply(entry.snapshot, ops);
      },
      invalidate: () => undefined,
    },
    rest: {
      searchPlacesAutocomplete: (args: unknown) => {
        requests.push(["search", args]);
        return Promise.resolve(found.map((p) => ({ place_id: p.place_id, description: p.name })));
      },
      getPlaceDetails: (id: string) => {
        requests.push(["details", id]);
        return Promise.resolve(must(found.find((p) => p.place_id === id)));
      },
      getPlacePhotos: (detail: unknown) => {
        requests.push(["photos", detail]);
        return Promise.resolve(options.photos ?? []);
      },
    },
  } as unknown as AppContext;
  return { ctx, sent, requests, trip: () => entry.snapshot };
}

/** A successful result, whole. */
export const said = (text: string) => ({ content: [{ type: "text", text }] });
/** A failed result, whole. */
export const failed = (text: string) => ({ ...said(text), isError: true });
