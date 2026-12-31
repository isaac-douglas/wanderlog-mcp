import { describe, expect, it } from "vitest";
import { rankGeos } from "../../src/resolvers/geo.ts";

const geo = (name: string, popularity?: number, more: Record<string, string> = {}) => ({
  name,
  ...(popularity === undefined ? {} : { popularity }),
  ...more,
});

const names = (found: { name: string }[]) => found.map((g) => g.name);

describe("rankGeos", () => {
  it("puts the exact name ahead of a more popular other one", () => {
    const found = [geo("Lake Tahoe (California)", 90), geo("South Lake Tahoe", 40)];

    expect(names(rankGeos(found, "South Lake Tahoe"))).toEqual([
      "South Lake Tahoe",
      "Lake Tahoe (California)",
    ]);
  });

  it("folds case, accents and spacing", () => {
    const found = [geo("Sao Paulo Coast", 90), geo("São  Paulo", 1)];

    expect(names(rankGeos(found, " sao paulo "))).toEqual(["São  Paulo", "Sao Paulo Coast"]);
  });

  it("takes a bracketed note after a name as no part of it", () => {
    const found = [geo("Lake Tahoe Area", 90), geo("Lake Tahoe (California)", 2)];

    expect(rankGeos(found, "lake tahoe")[0]?.name).toBe("Lake Tahoe (California)");
  });

  it("reads a country or state after a comma", () => {
    const found = [
      geo("Paris Region", 99),
      geo("Paris", 10, { countryName: "United States", stateName: "Texas" }),
      geo("Paris", 80, { countryName: "France" }),
    ];

    expect(rankGeos(found, "Paris, Texas")[0]).toBe(found[1]);
    expect(rankGeos(found, "Paris, France")[0]).toBe(found[2]);
    // Named alike, the popular one of them
    expect(rankGeos(found, "Paris")).toEqual([found[2], found[1], found[0]]);
  });

  it("goes by popularity where no name is exact, unknown counting least", () => {
    const found = [geo("Osaka Bay"), geo("Osaka Castle", 5), geo("Osaka North", 7)];

    expect(names(rankGeos(found, "Osak"))).toEqual(["Osaka North", "Osaka Castle", "Osaka Bay"]);
    expect(names(found)).toEqual(["Osaka Bay", "Osaka Castle", "Osaka North"]);
  });
});
