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
