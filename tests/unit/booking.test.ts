import { describe, expect, it } from "vitest";
import { describeBlock, hasExpense, isBookedAs, twinNote } from "../../src/resolvers/booking.ts";
import type { Block, TripPlan } from "../../src/types.ts";
import { must } from "../support/must.ts";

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

describe("a flight's cities, label and twins", () => {
  const flight = (extra: object) => ({ id: 1, type: "flight", ...extra }) as Block;

  it("does not take a missing city for a name", () => {
    const bare = flight({ depart: { airport: {} }, arrive: {} });
    const half = flight({ depart: { airport: { cityName: "Hanoi" } }, arrive: { airport: {} } });
    expect(isBookedAs(half, "hanoi to stryker was here")).toBe(false);
    expect(isBookedAs(bare, "stryker to was")).toBe(false);
    expect(isBookedAs(flight({ depart: {}, arrive: { airport: {} } }), "stryker to was")).toBe(
      false,
    );
  });

  it("finds no route for a rental car with no place to drop it off", () => {
    const car = { id: 1, type: "rentalCar", pickUp: { place: { name: "Faro" } }, dropOff: {} };
    expect(isBookedAs(car as unknown as Block, "faro to lagos")).toBe(false);
  });

  it("leaves 'flight' alone inside an airline's name", () => {
    const block = flight({ flightInfo: { airline: { name: "Red flight " }, number: 5 } });
    expect(describeBlock(block)).toBe("flight Red flight  5 ? → ?");
  });

  const tripWith = (blocks: Block[], budget?: object) =>
    ({ itinerary: { sections: [{ blocks }], budget } }) as unknown as TripPlan;
  const room = (id: number, confirmationNumber = "a") => flight({ id, confirmationNumber });

  it("counts only the identical entries", () => {
    const blocks = [room(1), room(2), room(3, "b")];
    expect(twinNote(tripWith(blocks), must(blocks[0]))).toContain("one of 2 identical");
  });

  it("finds the one expense among others that is linked", () => {
    const blocks = [room(1), room(2)];
    const budget = { expenses: [{ blockId: 99 }, { blockId: 2 }] };
    expect(twinNote(tripWith(blocks, budget), must(blocks[0]))).toBe("");
    expect(hasExpense(tripWith(blocks, {}), must(blocks[0]))).toBe(false);
  });
});
