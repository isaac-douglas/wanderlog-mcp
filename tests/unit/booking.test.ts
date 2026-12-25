import { describe, expect, it } from "vitest";
import { describeBlock } from "../../src/resolvers/booking.ts";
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
