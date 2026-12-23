/** Asserts that a value a test relies on is there, failing loudly where `?.` would skip it. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error(`expected a value, got ${String(value)}`);
  return value;
}
