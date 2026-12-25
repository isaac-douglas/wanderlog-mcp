import { isDeepStrictEqual } from "node:util";
import { defined } from "../guards.js";
import type { TripPlan } from "../types.js";
import { applyOp, type Json0Op } from "./apply.js";

/**
 * Whether a trip holds the changes a batch of ops was meant to make. "unclear" means something
 * else changed the very same things, "duplicated" that an inserted item is there twice.
 */
export type Verdict = "present" | "missing" | "unclear" | "duplicated";

interface Item {
  id: number | string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasId = (value: unknown): value is Item =>
  isObject(value) && (typeof value["id"] === "number" || typeof value["id"] === "string");

/** Sections, blocks, checklist items, expenses and journal stops: followed by id, not index. */
const isKeyed = (value: unknown): value is Item[] => Array.isArray(value) && value.every(hasId);

const byId = (list: Item[], id: Item["id"]) => list.filter((item) => item.id === id);

/** Whether anything anywhere inside `node` has this id. */
const holdsId = (node: unknown, id: Item["id"]): boolean =>
  typeof node === "object" &&
  node !== null &&
  ((node as Partial<Item>).id === id || Object.values(node).some((value) => holdsId(value, id)));

/** Whether an item of our own making, not where we put it, is in the trip all the same. */
type Elsewhere = (id: Item["id"]) => boolean;

function compareValue(before: unknown, meant: unknown, now: unknown): Verdict {
  if (isDeepStrictEqual(now, meant)) return "present";
  return isDeepStrictEqual(now, before) ? "missing" : "unclear";
}

/** Judges each difference between `before` and `meant` by what `now` holds there. */
function compare(
  before: unknown,
  meant: unknown,
  now: unknown,
  found: Verdict[],
  elsewhere: Elsewhere,
): void {
  if (isDeepStrictEqual(before, meant)) return;
  if (isKeyed(before) && isKeyed(meant) && isKeyed(now)) {
    compareLists(before, meant, now, found, elsewhere);
  } else if (isObject(before) && isObject(meant) && isObject(now)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(meant)])) {
      compare(before[key], meant[key], now[key], found, elsewhere);
    }
  } else {
    found.push(compareValue(before, meant, now));
  }
}

/** Only the items our ops added, removed, reordered or edited count: others may do as they like. */
function compareLists(
  before: Item[],
  meant: Item[],
  now: Item[],
  found: Verdict[],
  elsewhere: Elsewhere,
): void {
  for (const item of meant) {
    if (byId(before, item.id).length > 0) continue;
    const copies = byId(now, item.id).length;
    // Moved by someone since: it did arrive, and sending it again would double it
    const gone = elsewhere(item.id) ? "unclear" : "missing";
    found.push(copies === 0 ? gone : copies === 1 ? "present" : "duplicated");
  }
  for (const item of before) {
    const [wanted] = byId(meant, item.id);
    const [current] = byId(now, item.id);
    if (!wanted) found.push(current ? "missing" : "present");
    else compare(item, wanted, current, found, elsewhere);
  }
  const kept = (list: Item[]) =>
    list
      .map((item) => item.id)
      .filter((id) => [before, meant, now].every((other) => byId(other, id).length > 0));
  const order = [kept(before), kept(meant)] as const;
  if (!isDeepStrictEqual(...order)) found.push(compareValue(...order, kept(now)));
}

export function verifyOps(before: TripPlan, ops: Json0Op[], now: TripPlan): Verdict {
  const found: Verdict[] = [];
  const elsewhere: Elsewhere = (id) => holdsId(now, id) && !holdsId(before, id);
  compare(before, applyOp(before, ops), now, found, elsewhere);
  if (found.includes("duplicated")) return "duplicated";
  if (found.every((verdict) => verdict === "present")) return "present";
  return found.every((verdict) => verdict === "missing") ? "missing" : "unclear";
}

/** Where `key` of `from` is found in `to`, for lists followed by id. */
function sameKey(from: unknown, to: unknown, key: string | number): string | number | undefined {
  if (!Array.isArray(from)) return key;
  const item: unknown = from[key as number];
  if (!hasId(item) || !isKeyed(to)) return isDeepStrictEqual(from, to) ? key : undefined;
  const index = to.findIndex((other) => other.id === item.id);
  return index < 0 ? undefined : index;
}

const child = (node: unknown, key: string | number): unknown =>
  (node as Record<string | number, unknown> | undefined)?.[key];

/** The path for the op's last step, if what it assumes about its surroundings still holds. */
function lastKey(op: Json0Op, from: unknown, to: unknown): string | number | undefined {
  const key = defined(op.p.at(-1));
  if (Array.isArray(from) && Array.isArray(to)) {
    // An append stays an append, however the list grew
    if (op.li !== undefined && op.ld === undefined && key === from.length) return to.length;
    // A removal follows its item, as long as nobody has touched it
    if (op.ld !== undefined && op.li === undefined) {
      const index = sameKey(from, to, key);
      const same = index !== undefined && isDeepStrictEqual(child(from, key), child(to, index));
      return same ? index : undefined;
    }
  }
  return isDeepStrictEqual(from, to) ? key : undefined;
}

/**
 * `ops`, written against `before`, rewritten to do the same to `now`. Undefined when anything
 * they rely on has changed: better not to send them than to overwrite another editor's work.
 */
export function reanchorOps(
  before: TripPlan,
  ops: Json0Op[],
  now: TripPlan,
): Json0Op[] | undefined {
  let [from, to] = [before, now];
  const moved: Json0Op[] = [];
  for (const op of ops) {
    let [source, target]: [unknown, unknown] = [from, to];
    const path: (string | number)[] = [];
    for (const key of op.p.slice(0, -1)) {
      const found = sameKey(source, target, key);
      if (found === undefined) return undefined;
      path.push(found);
      [source, target] = [child(source, key), child(target, found)];
    }
    const last = lastKey(op, source, target);
    if (last === undefined) return undefined;
    const next = { ...op, p: [...path, last] };
    moved.push(next);
    [from, to] = [applyOp(from, [op]), applyOp(to, [next])];
  }
  return moved;
}
