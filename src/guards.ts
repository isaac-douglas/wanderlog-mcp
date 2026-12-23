/**
 * Reads a value that the surrounding code guarantees is there, such as a regex
 * group that always participates or an index already checked against a length.
 * Fails loudly instead of carrying `undefined` onwards.
 */
export function defined<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`Missing ${what}`);
  return value;
}

/** For `??` fallbacks that must also apply to an empty string. */
export function nonEmpty(value: string | null | undefined): string | undefined {
  return value === "" ? undefined : (value ?? undefined);
}
