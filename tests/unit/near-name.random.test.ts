/**
 * Seeded random names with accents, joined words and words inside words. A reference
 * made from a name must reach it or be asked about, and a part of a word nothing.
 */
import { expect, it } from "vitest";
import { findPlaceRefs, refuseUnclearPlace } from "../../src/resolvers/place-ref.ts";
import { must } from "../support/must.ts";
import { blocksOf, lisbonTrip, noteBlock, placeBlock, S } from "../support/trips.ts";

const FIRST = Number(process.env["RANDOM_SEED"] ?? 1);
const RUNS = Number(process.env["RANDOM_RUNS"] ?? 40);

/** Each word as written and as typed without its marks. None holds another whole. */
const WORDS = [
  ["Phở", "pho"],
  ["São", "sao"],
  ["Jorge", "jorge"],
  ["O’Neil", "oneil"],
  ["Sensō", "senso"],
  ["Central", "central"],
  ["World", "world"],
  ["39", "39"],
  ["Pier", "pier"],
  ["타워", "타워"],
  ["서울", "서울"],
  ["Đà", "da"],
] as const;
/** Joins with no space that are still the edge of a word. */
const joins = (left: string, right: string) =>
  left !== "39" || right !== "39" ? [" ", "-", ""] : [" ", "-"];

function rng(seed: number) {
  let state = seed % 2147483647 || 1;
  return (below: number) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

function scenario(seed: number) {
  const random = rng(seed * 7919);
  const one = <T>(list: readonly T[]) => must(list[random(list.length)]);
  const names = Array.from({ length: 2 + random(3) }, () => {
    const words = Array.from({ length: 1 + random(3) }, () => one(WORDS));
    const glue = words.slice(1).map((word, i) => one(joins(must(words[i])[1], word[1])));
    return { words, glue };
  });
  return { random, one, names };
}

const written = ({ words, glue }: ReturnType<typeof scenario>["names"][number]) =>
  words.map(([word], i) => (i ? `${String(glue[i - 1])}${word}` : word)).join("");

it("reaches the place a reference is made from, or asks", () => {
  for (let seed = FIRST; seed < FIRST + RUNS * 10; seed++) {
    const { random, names } = scenario(seed);
    const trip = lisbonTrip();
    blocksOf(trip, S.day2).splice(
      0,
      Infinity,
      ...names.map((n, i) => placeBlock(900 + i, written(n))),
    );
    const of = random(names.length);
    const { words, glue } = must(names[of]);
    const from = random(words.length);
    const to = from + 1 + random(words.length - from);
    const bothHangul = (at: number) =>
      [words[at - 1], words[at]].every((w) => /^\p{sc=Hangul}/u.test(String(w?.[0])));
    // As typed: without marks, and a dash or a joint left as it is or as a space
    const ref = words
      .slice(from, to)
      .map(([, typed], i) => {
        if (i === 0) return typed;
        const joint = String(glue[from + i - 1]);
        return `${joint === "" && !bothHangul(from + i) && random(2) ? " " : joint === "-" ? " " : joint}${typed}`;
      })
      .join("");
    const context = JSON.stringify({ seed, names: names.map(written), ref });

    const found = findPlaceRefs(trip, ref).map((m) => m.block.id);

    expect(found.length, context).toBeGreaterThan(0);
    const others = names.filter((_, i) => i !== of).map(written);
    const [, first] = must(words[from]);
    const loose = (name: string) =>
      name.normalize("NFD").replace(/[̀-ͯ’]/g, "").replace(/Đ/g, "D").normalize("NFC").toLowerCase();
    if (!others.some((name) => loose(name).includes(first))) {
      expect(found, context).toEqual([900 + of]);
    }
  }
});

it("takes nothing for a part of a word, whatever a note says", () => {
  const PARTS = ["entral", "orld", "orge", "enso", "ier"];
  for (let seed = FIRST; seed < FIRST + RUNS * 10; seed++) {
    const { one, names } = scenario(seed);
    const trip = lisbonTrip();
    const part = one(PARTS);
    blocksOf(trip, S.day2).splice(
      0,
      Infinity,
      noteBlock(800, `${part} list\n`),
      ...names.map((n, i) => placeBlock(900 + i, written(n))),
    );
    const held = names
      .map(written)
      .some((name) => name.toLowerCase().replace("ō", "o").includes(part));
    const context = JSON.stringify({ seed, names: names.map(written), part });

    expect(findPlaceRefs(trip, part), context).toEqual([]);
    if (!held) continue;
    expect(() => {
      refuseUnclearPlace(trip, part);
    }, context).toThrow("only inside");
  }
});
