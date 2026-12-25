/**
 * Reads a value that our own code guarantees is there, such as a regex group that
 * always participates or an index already checked against a length. Never use it
 * on data from Wanderlog: a field the types promise may still be missing.
 * There is no message parameter: the stack trace locates the throw.
 */
export function defined<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing a value the code relies on");
  return value;
}

/** For `??` fallbacks that must also apply to an empty string. */
export function nonEmpty(value: string | null | undefined): string | undefined {
  return value === "" ? undefined : (value ?? undefined);
}

/** Text from elsewhere on one line, so that it can't pass itself off as other lines. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A title as one line of a reply: others write them, and one may be missing. */
export function titleText(title: string | null | undefined): string {
  return oneLine(title ?? "") || "(untitled)";
}

/** Spacing as a reply shows it, but with what is at the ends kept. */
const collapsed = (text: string): string => text.replace(/\s+/g, " ");

/**
 * Those of `items` whose text holds `query`, spacing collapsed on both sides, so that one
 * stored as typed is never taken over one that only reads that way. A blank query names
 * nothing. A caller's folding of case goes on both before this.
 */
export function holding<T>(items: T[], query: string, textOf: (item: T) => string): T[] {
  const wanted = collapsed(query);
  if (wanted.trim() === "") return [];
  return items.filter((item) => collapsed(textOf(item)).includes(wanted));
}

/**
 * A sentence for a list of matches, if one of them cannot be picked: another holds all of its
 * text, and `toldApart` finds nothing by which a call could leave that one out.
 */
export function cannotPick<T>(
  matches: T[],
  textOf: (item: T) => string,
  toldApart: (wanted: T, other: T) => boolean,
): string {
  const stuck = matches.some((wanted) =>
    matches.some(
      (other) =>
        other !== wanted &&
        !toldApart(wanted, other) &&
        holding([other], oneLine(textOf(wanted)), textOf).length > 0,
    ),
  );
  return stuck
    ? " Some of these read too much alike to be picked here: change those on wanderlog.com."
    : "";
}
