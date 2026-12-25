import type { CacheEntry } from "../cache/trip-cache.js";
import type { Json0Op } from "../ot/apply.js";
import { defined } from "../guards.js";
import type { Section, TripPlan } from "../types.js";
import { describeSection } from "./shared.js";
import { errorResult, textResult, type ToolResult } from "./tool-result.js";

interface NewItem {
  id: number;
  /**
   * Set for what goes inside a block, `id` being the block's: the tool itself says when that
   * block is gone, and this only when the day or list around it is.
   */
  inside?: boolean;
  /** The section it was meant for; a section, expense or journal stop of its own has none. */
  into?: Section | undefined;
}

const holding = (trip: TripPlan, id: number) =>
  trip.itinerary.sections.find(
    (section) => section.id === id || section.blocks.some((block) => block.id === id),
  );

const listed = (trip: TripPlan, id: number) =>
  [...(trip.itinerary.budget?.expenses ?? []), ...(trip.itinerary.journal?.stops ?? [])].some(
    (item) => (item as { id?: unknown }).id === id,
  );

/** What `ops` insert into `trip`, by id. */
function newItems(trip: TripPlan, ops: Json0Op[]): NewItem[] {
  return ops.flatMap(({ p, li }) => {
    if (li === undefined) return [];
    // A section made along with its first item is followed as itself
    const item = li as { id: number };
    const into = p[3] === "blocks" ? trip.itinerary.sections[p[2] as number] : undefined;
    if (into && p[5] === "items") {
      return [{ id: defined(into.blocks[p[4] as number]).id, into, inside: true }];
    }
    return [{ id: item.id, into }];
  });
}

/**
 * For the add tools. Someone can remove a day or list just as something is added to it, and
 * the server then drops our insert without a word. So each tool submits its inserts through
 * here and replies through here, which looks for them in the trip as it now is. This costs no
 * request: the checked submit has already brought the trip up to date where anyone else wrote.
 */
export class Added {
  private readonly items: NewItem[] = [];
  private entry!: CacheEntry;

  async submit(
    entry: CacheEntry,
    submit: (ops: Json0Op[]) => Promise<void>,
    ops: Json0Op[],
  ): Promise<void> {
    this.entry = entry;
    this.items.push(...newItems(entry.snapshot, ops));
    await submit(ops);
  }

  /** For a section that was gone before there was anything to send to it. */
  missed(into: Section): void {
    // No item has this id, so the reply finds it missing
    this.items.push({ id: -1, into });
  }

  /** `success` if every item is where it was put, and otherwise what became of `what`. */
  reply(what: string, success: string, was = "was"): ToolResult {
    const trip = this.entry.snapshot;
    const kept: string[] = [];
    const moved: string[] = [];
    const lost: string[] = [];
    for (const { id, into, inside } of this.items) {
      const found = holding(trip, id);
      if (found) {
        if (!into) continue;
        kept.push(describeSection(into));
        if (found.id !== into.id) {
          moved.push(` Someone moved it to ${describeSection(found)} at the same moment.`);
        }
      } else if (into && !trip.itinerary.sections.some((section) => section.id === into.id)) {
        lost.push(
          `${describeSection(into)} was removed at the same moment, so ${what} ${was} not added`,
        );
      } else if (!inside && !listed(trip, id)) {
        lost.push(`someone removed ${what} at the same moment, so it is not in the trip`);
      }
    }
    if (lost.length === 0) return textResult(`${success}${moved.join("")}`);
    const partly = kept.length
      ? `Only part of the change was saved: ${what} was added to ${kept.join(" and ")}, but `
      : "";
    return errorResult(
      `${partly}${lost.join("; and ")}.${moved.join("")}\n\nCheck the trip with wanderlog_get_trip before adding it again.`,
    );
  }
}
