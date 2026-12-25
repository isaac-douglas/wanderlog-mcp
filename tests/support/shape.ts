// Describes a response body for a public log: types only, and no key we don't already know,
// since a map may be keyed by an email address, username or id.
const KNOWN_KEYS = new Set([
  // ShareDB frames
  "a",
  "c",
  "d",
  "v",
  "src",
  "seq",
  "op",
  "success",
  "error",
  "errors",
  "message",
  "code",
  "status",
  "reason",
  "payload",
  "data",
  "user",
  "id",
  "username",
  "name",
  "email",
  "key",
  "title",
  "tripPlan",
  "resources",
  "geos",
  "ownTripPlans",
  "friendsTripPlans",
  "friendsPrivateSharedTripPlans",
]);

/** Booleans and null are shown, as they hold no data. */
export function shapeOf(value: unknown, depth = 3): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value !== "object") return typeof value;
  if (depth === 0) return Array.isArray(value) ? "array" : "object";
  if (Array.isArray(value)) {
    return value.length === 0 ? "[]" : `[${shapeOf(value[0], depth - 1)}, ...]`;
  }
  const fields = Object.entries(value).map(
    ([key, v]) => `${KNOWN_KEYS.has(key) ? key : "<other>"}: ${shapeOf(v, depth - 1)}`,
  );
  return `{${fields.join(", ")}}`;
}
