/** `value`, or a test failure if it is missing. */
export function must<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) {
    throw new Error(`Expected a value, got ${String(value)}`);
  }
  return value;
}
