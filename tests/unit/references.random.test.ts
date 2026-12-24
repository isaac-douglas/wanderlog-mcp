/**
 * Seeded random trips and references. The resolver must find the one block a
 * plain reading allows, say it is ambiguous, or find nothing: never pick one of
 * several.
 */
import { describe, expect, it } from "vitest";
import { resolveFlightRef } from "../../src/resolvers/flight-ref.ts";
import { resolvePlaceRef } from "../../src/resolvers/place-ref.ts";
import type { TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";

const WORDS = ["cafe", "tour", "blast", "last", "1st", "21st", "second", "hotel", "the", "cup"];
const ORDINALS: [string, number | "last"][] = [
  ["1st", 1],
  ["first", 1],
  ["second", 2],
  ["3rd", 3],
  ["last", "last"],
];
const DATES = ["2026-05-01", "2026-05-02", "2026-05-03"];

interface Named {
  id: number;
  name: string;
  /** Set on hotel bookings, which may still lack a check-in. */
  stay?: { checkIn?: string | undefined } | undefined;
}

let seed = 20261224;
function random(below: number): number {
  seed = (seed * 48271) % 2147483647;
  return seed % below;
}
const oneOf = <T>(list: T[]): T => must(list[random(list.length)]);
const words = (count: number) => Array.from({ length: count }, () => oneOf(WORDS)).join(" ");

function tripOf(places: Named[]): TripPlan {
  const block = ({ id, name, stay }: Named) => ({
    id,
    type: "place",
    place: { name, place_id: String(id) },
    ...(stay && { hotel: { checkIn: stay.checkIn ?? null, checkOut: null } }),
  });
  const section = (type: string, of: Named[]) => ({
    type,
    mode: "placeList",
    heading: "",
    date: null,
    blocks: of.map(block),
  });
  const booked = places.filter((p) => p.stay);
  const others = places.filter((p) => !p.stay);
  return {
    itinerary: { sections: [section("hotels", booked), section("normal", others)] },
  } as unknown as TripPlan;
}

/** The ordinal reading of `list`: one entry when its order settles it, else all. */
function counted(list: Named[], position: number | "last"): Named[] {
  const booked = list.every((p) => p.stay);
  const dateOf = (p: Named) => p.stay?.checkIn ?? "9999";
  const ordered = booked ? [...list].sort((a, b) => dateOf(a).localeCompare(dateOf(b))) : list;
  const match = ordered[position === "last" ? ordered.length - 1 : position - 1];
  if (!match) return [];
  const unsure =
    booked &&
    ordered.length > 1 &&
    (ordered.some((p) => !p.stay?.checkIn) ||
      ordered.some((p) => p !== match && dateOf(p) === dateOf(match)));
  return unsure ? ordered : [match];
}

/** Every block a plain reading of `ref` allows. */
function readings(places: Named[], ref: string): Named[] {
  // The trip lists bookings first
  const filed = [...places.filter((p) => p.stay), ...places.filter((p) => !p.stay)];
  const whole = (text: string) => filed.filter((p) => p.name === text);
  const byName = (text: string) =>
    whole(text).length > 0 ? whole(text) : filed.filter((p) => p.name.includes(text));
  const booked = filed.filter((p) => p.stay);
  const meant = (text: string) =>
    ["hotel", "the hotel"].includes(text) && booked.length > 0 ? booked : byName(text);

  if (whole(ref).length > 0) return whole(ref);
  const phrase = ref.replace(/^the /, "");
  const [first, ...rest] = phrase.split(" ");
  const ordinal = ORDINALS.find(([word]) => word === first);
  if (!ordinal || rest.length === 0) return meant(ref);
  if (whole(phrase).length > 0) return whole(phrase);
  const named = filed.filter((p) => ` ${p.name} `.includes(` ${phrase} `));
  return [...new Set([...counted(meant(rest.join(" ")), ordinal[1]), ...named])];
}

function idsOf(
  result: ReturnType<typeof resolvePlaceRef> | ReturnType<typeof resolveFlightRef>,
): number[] {
  if (result.kind === "none") return [];
  if (result.kind === "unique") return [result.match.block.id];
  return result.candidates.map((c) => c.block.id);
}

describe("references on random trips", () => {
  it("finds the one a plain reading allows, or says it is ambiguous, or finds nothing", () => {
    for (let run = 0; run < 4000; run++) {
      const places = Array.from({ length: 1 + random(5) }, (_, id) => ({
        id,
        name: words(1 + random(3)),
        stay: random(3) === 0 ? { checkIn: random(4) === 0 ? undefined : oneOf(DATES) } : undefined,
      }));
      const article = random(3) === 0 ? "the " : "";
      const prefix = random(2) === 0 ? "" : `${article}${oneOf(ORDINALS)[0]} `;
      const ref = `${prefix}${random(3) === 0 ? "hotel" : words(1 + random(2))}`;

      const found = idsOf(resolvePlaceRef(tripOf(places), ref)).sort((a, b) => a - b);
      const expected = readings(places, ref)
        .map((p) => p.id)
        .sort((a, b) => a - b);

      expect({ run, ref, places, found }).toEqual({ run, ref, places, found: expected });
    }
  });

  it("counts flights the same way through both resolvers", () => {
    for (let run = 0; run < 1500; run++) {
      const blocks = Array.from({ length: 1 + random(4) }, (_, id) => ({
        id,
        type: "flight",
        depart: {
          ...(random(5) > 0 && { date: oneOf(DATES) }),
          ...(random(3) > 0 && { time: oneOf(["08:00", "17:30"]) }),
        },
      }));
      const trip = {
        itinerary: { sections: [{ type: "flights", mode: "placeList", heading: "", blocks }] },
      } as unknown as TripPlan;
      const ref = `${oneOf(ORDINALS)[0]} flight`;

      expect([run, idsOf(resolvePlaceRef(trip, ref))]).toEqual([
        run,
        idsOf(resolveFlightRef(trip, ref)),
      ]);
    }
  });
});
