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

const KINDS = ["hotel", "flight", "train", "ferry", "bus", "car"];
// Names made of kind words, and of words that merely contain one
const WORDS = [
  ...["cafe", "tour", "blast", "last", "1st", "21st", "second", "the", "cup"],
  ...["columbus", "carmo", "trains", ...KINDS],
];
const ORDINALS: [string, number | "last"][] = [
  ["1st", 1],
  ["first", 1],
  ["second", 2],
  ["3rd", 3],
  ["last", "last"],
];
const DATES = ["2026-05-01", "2026-05-02", "2026-05-03"];

/** A place, or a booking of one of the kinds. Only places and hotels have names. */
interface Entry {
  id: number;
  name: string;
  kind?: string | undefined;
  date?: string | undefined;
}

let seed = 20261224;
function random(below: number): number {
  seed = (seed * 48271) % 2147483647;
  return seed % below;
}
const oneOf = <T>(list: T[]): T => must(list[random(list.length)]);
const words = (count: number) => Array.from({ length: count }, () => oneOf(WORDS)).join(" ");

function entry(id: number): Entry {
  const kind = random(2) === 0 ? oneOf(KINDS) : undefined;
  const name = kind === undefined || kind === "hotel" ? words(1 + random(3)) : "";
  return { id, name, kind, date: kind && random(4) > 0 ? oneOf(DATES) : undefined };
}

function blockOf({ id, name, kind, date }: Entry) {
  const place = { name, place_id: String(id) };
  // The number keeps two bookings from being identical, which would let an ordinal pick
  const booking = { id, confirmationNumber: String(id) };
  const when = date ? { date } : {};
  if (kind === undefined) return { id, type: "place", place };
  if (kind === "hotel") {
    return { ...booking, type: "place", place, hotel: { checkIn: date ?? null, checkOut: null } };
  }
  if (kind === "car") return { ...booking, type: "rentalCar", pickUp: when };
  return { ...booking, type: kind, depart: when };
}

const SECTION_OF: Record<string, string> = {
  hotel: "hotels",
  flight: "flights",
  car: "rentalCars",
};

/** Bookings by kind, then the places. */
function tripOf(entries: Entry[]): TripPlan {
  const sections = [...KINDS, undefined].map((kind) => ({
    type: kind === undefined ? "normal" : (SECTION_OF[kind] ?? "transit"),
    mode: "placeList",
    heading: "",
    date: null,
    blocks: entries.filter((e) => e.kind === kind).map(blockOf),
  }));
  return { itinerary: { sections } } as unknown as TripPlan;
}

/** The ordinal reading of `list`: one entry when its order settles it, else all. */
function counted(list: Entry[], position: number | "last"): Entry[] {
  const booked = list.every((e) => e.kind);
  const dateOf = (e: Entry) => e.date ?? "9999";
  const ordered = booked ? [...list].sort((a, b) => dateOf(a).localeCompare(dateOf(b))) : list;
  const match = ordered[position === "last" ? ordered.length - 1 : position - 1];
  if (!match) return [];
  const unsure =
    booked &&
    ordered.length > 1 &&
    (ordered.some((e) => !e.date) || ordered.some((e) => e !== match && e.date === match.date));
  return unsure ? ordered : [match];
}

/** Every block a plain reading of `ref` allows. */
function readings(entries: Entry[], ref: string): Entry[] {
  const found = plainReadings(entries, ref);
  // An article no name has is passed over, but not before a kind word
  if (found.length > 0 || !ref.startsWith("the ") || KINDS.includes(ref.slice(4))) return found;
  return plainReadings(entries, ref.slice(4));
}

function plainReadings(entries: Entry[], ref: string): Entry[] {
  const filed = [...KINDS, undefined].flatMap((kind) => entries.filter((e) => e.kind === kind));
  const places = filed.filter((e) => e.name !== "");
  const whole = (text: string) => places.filter((p) => p.name === text);
  const asWords = (text: string) => places.filter((p) => ` ${p.name} `.includes(` ${text} `));
  // Part of a name counts from the start of a word: "last" is not in "blast"
  const meant = (text: string) => {
    const kind = text.replace(/^(the|my) /, "");
    const isKind = KINDS.includes(kind);
    const booked = filed.filter((e) => e.kind === kind);
    if (isKind && booked.length > 0) return booked;
    if (whole(text).length > 0) return whole(text);
    return isKind ? asWords(text) : places.filter((p) => ` ${p.name}`.includes(` ${text}`));
  };

  if (whole(ref).length > 0) return whole(ref);
  const phrase = ref.replace(/^(the|my) /, "");
  const [first, ...rest] = phrase.split(" ");
  const ordinal = ORDINALS.find(([word]) => word === first);
  if (!ordinal || rest.length === 0) return meant(ref);
  if (whole(phrase).length > 0) return whole(phrase);
  return [...new Set([...counted(meant(rest.join(" ")), ordinal[1]), ...asWords(phrase)])];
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
    for (let run = 0; run < 6000; run++) {
      const entries = Array.from({ length: 1 + random(5) }, (_, id) => entry(id));
      const article = oneOf(["", "", "the ", "my "]);
      const ordinal = random(2) === 0 ? "" : `${oneOf(ORDINALS)[0]} `;
      const what = random(2) === 0 ? oneOf(KINDS) : words(1 + random(2));
      const ref = `${article}${ordinal}${what}`;

      const found = idsOf(resolvePlaceRef(tripOf(entries), ref)).sort((a, b) => a - b);
      const expected = readings(entries, ref)
        .map((e) => e.id)
        .sort((a, b) => a - b);

      expect({ run, ref, entries, found }).toEqual({ run, ref, entries, found: expected });
    }
  });

  it("counts flights the same way through both resolvers", () => {
    for (let run = 0; run < 1500; run++) {
      const blocks = Array.from({ length: 1 + random(4) }, (_, id) => ({
        id,
        type: "flight",
        confirmationNumber: String(random(2)),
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
