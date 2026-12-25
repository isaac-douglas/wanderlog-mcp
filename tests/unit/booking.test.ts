import { describe, expect, it } from "vitest";
import { describeBlock, isBookedAs } from "../../src/resolvers/booking.ts";
import type { Block } from "../../src/types.ts";

describe("describeBlock", () => {
  const place = (name: string) => ({ name, place_id: "p" });
  const from = { place: place("A"), date: "2026-05-03", time: "08:00" };
  const to = { place: place("B") };

  it.each<[object, string]>([
    [{ type: "place", place: place("Inn") }, "Inn"],
    [{ type: "place", place: {} }, "(unnamed place)"],
    [
      { type: "place", place: place("Inn"), hotel: { checkIn: "2026-05-03", checkOut: "05-04" } },
      "Inn (check-in 2026-05-03, check-out 05-04)",
    ],
    [{ type: "flight", flightInfo: { number: 12 } }, "flight 12 ? → ?"],
    [{ type: "train", carrier: "JR", depart: from, arrive: to }, "JR train A → B 2026-05-03 08:00"],
    [{ type: "ferry" }, "ferry ? → ?"],
    [{ type: "rentalCar", pickUp: from, dropOff: to }, "rental car A → B 2026-05-03 08:00"],
    [{ type: "bus", depart: { date: "2026-05-03" }, arrive: {} }, "bus ? → ? 2026-05-03"],
    [
      { type: "rentalCar", pickUp: { date: "2026-05-03" }, dropOff: { date: "2026-05-04" } },
      "rental car ? → ? 2026-05-03",
    ],
    [{ type: "note" }, "note block"],
  ])("tells %j apart", (block, expected) => {
    expect(describeBlock(block as Block)).toBe(expected);
  });
});

describe("isBookedAs", () => {
  const end = (name: string) => ({ place: { name, place_id: "p" } });
  // Brackets, so that there is a place in each name where empty text would match
  const [depart, arrive] = [end("Paris (Nord)"), end("Lyon (Est)")];
  const leg = { id: 1, type: "train", depart, arrive } as Block;

  it.each(["→ lyon", "paris →", "> lyon", "lyon to paris", "paris to nice", "nice to lyon"])(
    "does not take %j for the route from Paris to Lyon",
    (ref) => {
      expect(isBookedAs(leg, ref)).toBe(false);
    },
  );

  it("needs both ends to be there", () => {
    const half = { id: 1, type: "train", depart: end("Paris") } as Block;
    expect(isBookedAs(half, "paris to lyon")).toBe(false);
    const noStart = { id: 3, type: "train", depart: {}, arrive: end("Lyon") } as Block;
    const noEnd = { id: 4, type: "train", depart: end("Paris"), arrive: {} } as Block;
    expect(isBookedAs(noStart, "stryker was here to lyon")).toBe(false);
    expect(isBookedAs(noEnd, "paris to stryker was here")).toBe(false);
    expect(isBookedAs({ id: 2, type: "train" }, "stryker to was")).toBe(false);
  });

  it("does not take a flight with no airline for one of a given airline", () => {
    const flight = { id: 1, type: "flight", flightInfo: { number: 1 } } as Block;
    expect(isBookedAs(flight, "ua1")).toBe(false);
    expect(isBookedAs(flight, "1")).toBe(true);
  });
});
