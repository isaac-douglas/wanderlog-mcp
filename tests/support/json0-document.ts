import { isDeepStrictEqual } from "node:util";
import json0 from "ot-json0";
import richText from "rich-text";
import { must } from "./must.ts";

/**
 * The fake's authoritative OT engine: the reference ot-json0 and rich-text types,
 * deliberately sharing no code with src/ot or src/rich-text. The reference apply
 * silently accepts wrong `od`/`ld` values and overshooting retains, so every
 * component is checked against the current document first.
 */
json0.type.registerSubtype(richText.type);

export type Path = (string | number)[];
export interface Component {
  p: Path;
  [field: string]: unknown;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function fail(component: Component, reason: string): never {
  throw new Error(`Invalid op at ${JSON.stringify(component.p)}: ${reason}`);
}

const isIndex = (key: unknown, length: number): key is number =>
  Number.isInteger(key) && (key as number) >= 0 && (key as number) < length;

function parentOf(doc: unknown, component: Component): unknown {
  let node = doc;
  for (const key of component.p.slice(0, -1)) {
    const found = Array.isArray(node)
      ? isIndex(key, node.length)
      : typeof node === "object" && node !== null && typeof key === "string" && key in node;
    if (!found) fail(component, `no node at ${JSON.stringify(key)}`);
    node = (node as Record<string | number, unknown>)[key];
  }
  return node;
}

function checkRichText(component: Component, target: unknown): void {
  if (component["t"] !== "rich-text") fail(component, `unknown subtype ${String(component["t"])}`);
  const delta = Array.isArray(component["o"])
    ? component["o"]
    : (component["o"] as { ops?: unknown } | undefined)?.ops;
  if (!Array.isArray(delta)) fail(component, "rich-text payload must be a delta");
  const existing = (target as { ops?: { insert?: unknown }[] } | undefined)?.ops ?? [];
  let available = existing.reduce(
    (n, op) => n + (typeof op.insert === "string" ? op.insert.length : 1),
    0,
  );
  for (const op of delta as Record<string, unknown>[]) {
    const kinds = ["insert", "retain", "delete"].filter((kind) => kind in op);
    if (kinds.length !== 1) fail(component, `bad delta op ${JSON.stringify(op)}`);
    if (kinds[0] !== "insert") available -= op[must(kinds[0])] as number;
  }
  if (available < 0) fail(component, "delta reaches past the end of the text");
}

function check(doc: unknown, component: Component): void {
  if (!Array.isArray(component.p) || component.p.length === 0) fail(component, "empty path");
  const parent = parentOf(doc, component);
  const key = must(component.p.at(-1));
  const fields = Object.keys(component)
    .filter((field) => field !== "p")
    .sort()
    .join(",");
  const current = (parent as Record<string | number, unknown> | null | undefined)?.[key];

  if (["li", "ld", "ld,li", "lm"].includes(fields)) {
    if (!Array.isArray(parent)) fail(component, "list op on a non-array");
    const limit = fields === "li" ? parent.length + 1 : parent.length;
    if (!isIndex(key, limit)) fail(component, `index ${key} out of bounds`);
    if (fields === "lm" && !isIndex(component["lm"], parent.length))
      fail(component, "bad lm target");
    if ("ld" in component && !isDeepStrictEqual(current, component["ld"]))
      fail(component, "ld does not match the document");
  } else if (["oi", "od", "od,oi"].includes(fields)) {
    if (typeof parent !== "object" || parent === null || Array.isArray(parent))
      fail(component, "object op on a non-object");
    if (typeof key !== "string") fail(component, "object op needs a string key");
    if (!("od" in component)) {
      if (key in parent) fail(component, "oi over an existing key without od");
    } else if (!(key in parent) || !isDeepStrictEqual(current, component["od"])) {
      fail(component, "od does not match the document");
    }
  } else if (fields === "na") {
    if (typeof current !== "number") fail(component, "na on a non-number");
  } else if (fields === "o,t") {
    checkRichText(component, current);
  } else {
    fail(component, `unsupported op shape {${fields}}`);
  }
}

/** Applies ops all-or-nothing to a copy of `doc`, throwing on the first invalid component. */
export function applyStrict<T>(doc: T, ops: Component[]): T {
  if (!Array.isArray(ops)) throw new Error("Invalid op: not an array");
  let next = clone(doc);
  for (const component of clone(ops)) {
    check(next, component);
    next = clone(json0.type.apply(next, [component]) as T);
  }
  return next;
}

/** Rebases a client op over one that reached the server first, as ShareDB does. */
export function rebase(ops: Component[], applied: Component[]): Component[] {
  // A transformed rich-text payload comes out as a Delta, sent as {ops:[...]} just as live does
  return clone(json0.type.transform(clone(ops), clone(applied), "left") as Component[]);
}
