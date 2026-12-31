interface NamedGeo {
  name: string;
  stateName?: string | null;
  countryName?: string | null;
  popularity?: number;
}

/** Case, accents and spacing apart. */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
}

const nameForms = (geo: NamedGeo) => {
  const name = foldText(geo.name);
  return [name, name.replace(/ \([^()]*\)$/, "")];
};

const placesOf = (geo: NamedGeo) =>
  [geo.stateName, geo.countryName].flatMap((part) => (part ? [foldText(part)] : []));

/** Whether `wanted` names this geo, alone or followed by its state or country. */
function isNamed(geo: NamedGeo, wanted: string): boolean {
  const places = placesOf(geo);
  return nameForms(geo).some(
    (n) => wanted === n || places.some((place) => wanted === `${n}, ${place}`),
  );
}

/**
 * Orders geos by how much of `wanted` they are named by: all of it, then the text before its first
 * comma, and between those by how much of the rest they say of themselves. Where they say none of
 * it, only a geo within a state of another name counts: "Washington, DC" is not the state.
 */
function byName(wanted: string): (a: NamedGeo, b: NamedGeo) => number {
  const parts = wanted.split(",").map((part) => part.trim());
  const rest = parts.slice(1);
  const rank = (geo: NamedGeo) => {
    if (isNamed(geo, wanted)) return [2, 0] as const;
    if (!nameForms(geo).includes(String(parts[0]))) return [0, 0] as const;
    const said = placesOf(geo).filter((place) => rest.includes(place)).length;
    const inAnother = geo.stateName && !nameForms(geo).includes(foldText(geo.stateName));
    return said > 0 || inAnother ? ([1, said] as const) : ([0, 0] as const);
  };
  return (a, b) => {
    const [first, second] = [rank(a), rank(b)];
    return second[0] - first[0] || second[1] - first[1];
  };
}

/**
 * Geos for a destination name: those it names first, since the most popular match may be another
 * place (South Lake Tahoe against Lake Tahoe), then by popularity.
 */
export function rankGeos<T extends NamedGeo>(candidates: T[], destination: string): T[] {
  const named = byName(foldText(destination));
  return [...candidates].sort((a, b) => named(a, b) || (b.popularity ?? 0) - (a.popularity ?? 0));
}

/**
 * The one geo to write to. Where none is named in full, popularity does not choose between them:
 * Wanderlog's own order does ("Paris, TX" is not Paris, France).
 */
export function destinationGeo<T extends NamedGeo>(
  candidates: T[],
  destination: string,
): T | undefined {
  const wanted = foldText(destination);
  if (candidates.some((geo) => isNamed(geo, wanted))) return rankGeos(candidates, destination)[0];
  return [...candidates].sort(byName(wanted))[0];
}
