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

/** Whether `wanted` names this geo, alone or followed by its state or country. */
function isNamed(geo: NamedGeo, wanted: string): boolean {
  const name = foldText(geo.name);
  const names = [name, name.replace(/ \([^()]*\)$/, "")];
  const places = [geo.stateName, geo.countryName].flatMap((part) => (part ? [foldText(part)] : []));
  return names.some((n) => wanted === n || places.some((place) => wanted === `${n}, ${place}`));
}

/**
 * Geos for a destination name: those it names exactly first, since the most popular match may be
 * another place (South Lake Tahoe against Lake Tahoe), then by popularity.
 */
export function rankGeos<T extends NamedGeo>(candidates: T[], destination: string): T[] {
  const wanted = foldText(destination);
  return [...candidates].sort(
    (a, b) =>
      Number(isNamed(b, wanted)) - Number(isNamed(a, wanted)) ||
      (b.popularity ?? 0) - (a.popularity ?? 0),
  );
}
