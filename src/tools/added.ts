import type { CacheEntry } from "../cache/trip-cache.js";
import { defined } from "../guards.js";
import type { Json0Op } from "../ot/apply.js";
import { deltaPlainText } from "../rich-text.js";
import type { RichText, Section, TripPlan } from "../types.js";
import { buildNoteDelta, describeSection } from "./shared.js";
import { errorResult, textResult, type ToolResult } from "./tool-result.js";

/** What a tool wrote onto a place after inserting it. */
interface Written {
  note?: string | undefined;
  startTime?: string | undefined;
  endTime?: string | undefined;
}

interface NewItem {
  id: number;
  /** The section it was meant for; a section, expense or journal stop of its own has none. */
  into?: Section | undefined;
  /** For a checklist item, the checklist it was put in. */
  checklist?: number | undefined;
  written?: Written | undefined;
}

interface Held {
  id: number;
  items?: { id?: number }[];
  text?: RichText;
  startTime?: string;
  endTime?: string;
}

/** The section `id` is in now, or is, and the block that is or holds it. */
function find(trip: TripPlan, id: number) {
  for (const section of trip.itinerary.sections) {
    if (section.id === id) return { section, block: undefined };
    const block = (section.blocks as unknown as Held[]).find(
      (held) => held.id === id || held.items?.some((item) => item.id === id),
    );
    if (block) return { section, block };
  }
  return undefined;
}

const listed = (trip: TripPlan, id: number) =>
  [...(trip.itinerary.budget?.expenses ?? []), ...(trip.itinerary.journal?.stops ?? [])].some(
    (item) => (item as { id?: unknown }).id === id,
  );

/** What `ops` insert into `trip`, by id. */
function newItems(trip: TripPlan, ops: Json0Op[]): NewItem[] {
  return ops.flatMap(({ p, li }): NewItem[] => {
    if (li === undefined) return [];
    const item = li as { id: number; blocks?: Held[] };
    // A section made along with what goes into it: what matters is what goes into it
    if (item.blocks?.length) {
      return item.blocks.map(({ id }) => ({ id, into: li as Section }));
    }
    const into = p[3] === "blocks" ? trip.itinerary.sections[p[2] as number] : undefined;
    const checklist =
      p[5] === "items" ? (defined(into).blocks[p[4] as number] as Held).id : undefined;
    return [{ id: item.id, into, checklist }];
  });
}

/** Which of the things written onto `block` it does not have. */
function missing(block: Held | undefined, written: Written): string[] {
  const { note, startTime, endTime } = written;
  const lacks: string[] = [];
  const wanted = note && deltaPlainText(buildNoteDelta(note)).trim();
  if (wanted && !deltaPlainText(block?.text).includes(wanted)) lacks.push("note");
  if (startTime && block?.startTime !== startTime) lacks.push("start time");
  if (endTime && block?.endTime !== endTime) lacks.push("end time");
  return lacks;
}

/**
 * For the add tools. Someone can remove or move things just as something is added to them, and
 * the server then drops our change without a word. So each tool submits its inserts through
 * here and replies through here, which looks for them in the trip as it now is. This costs no
 * request: the checked submit has already brought the trip up to date where anyone else wrote.
 */
export class Added {
  private readonly items: NewItem[] = [];
  private entry!: CacheEntry;

  /** `written` is what the tool goes on to write onto the new place. */
  async submit(
    entry: CacheEntry,
    submit: (ops: Json0Op[]) => Promise<void>,
    ops: Json0Op[],
    written?: Written,
  ): Promise<void> {
    this.entry = entry;
    this.items.push(...newItems(entry.snapshot, ops).map((item) => ({ ...item, written })));
    await submit(ops);
  }

  /** For a section that was gone before there was anything to send to it. */
  missed(into: Section): void {
    // No item has this id, so the reply finds it missing
    this.items.push({ id: -1, into });
  }

  /** `success` if everything is where it was put, and otherwise what became of `what`. */
  reply(what: string, success: string, several = false): ToolResult {
    const trip = this.entry.snapshot;
    const [was, it, is] = several ? ["were", "them", "they are"] : ["was", "it", "it is"];
    const copies = new Set(this.items.map((item) => item.into)).size > 1;
    const kept = new Set<string>();
    const moved = new Set<string>();
    const lost = new Set<string>();
    const unsaved = new Set<string>();
    for (const { id, into, checklist, written } of this.items) {
      const found = find(trip, id);
      if (found) {
        if (into) {
          kept.add(describeSection(into));
          if (found.section.id !== into.id) {
            const which = copies ? `the copy for ${describeSection(into)}` : it;
            moved.add(
              ` Someone moved ${which} to ${describeSection(found.section)} at the same moment.`,
            );
          }
        }
        const lacks = written ? missing(found.block, written) : [];
        if (lacks.length > 0) {
          // Never written, or written and since rewritten: the trip cannot say which
          const [are, they, them] =
            lacks.length > 1 ? ["are", "they were", "them"] : ["is", "it was", "it"];
          unsaved.add(
            `its ${lacks.join(" and ")} ${are} not on the copy in ${describeSection(found.section)} (${they} not saved, or someone changed ${them})`,
          );
        }
        continue;
      }
      const notAdded = `at the same moment, so ${what} ${was} not added`;
      const holder = checklist === undefined ? undefined : find(trip, checklist);
      if (into && !trip.itinerary.sections.some((section) => section.id === into.id)) {
        lost.add(`${describeSection(into)} was removed ${notAdded}`);
      } else if (checklist !== undefined && !holder) {
        lost.add(`someone removed the checklist ${notAdded}`);
      } else if (holder && holder.section.id !== defined(into).id) {
        lost.add(`someone moved the checklist to ${describeSection(holder.section)} ${notAdded}`);
      } else if (!listed(trip, id)) {
        lost.add(`someone removed ${what} at the same moment, so ${is} not in the trip`);
      }
    }
    const notes = [...moved].join("");
    const wrong = [...lost, ...unsaved];
    if (wrong.length === 0) return textResult(`${success}${notes}`);
    const partly = "Only part of the change was saved: ";
    let prefix = "";
    if (lost.size === 0) prefix = `${partly}${what} ${was} added, but `;
    else if (kept.size > 0) {
      prefix = `${partly}${what} ${was} added to ${[...kept].join(" and ")}, but `;
    }
    const advice =
      unsaved.size > 0
        ? "Check the trip with wanderlog_get_trip. If nothing else was written there, set it with wanderlog_annotate_place rather than adding the place again."
        : "Check the trip with wanderlog_get_trip before adding it again.";
    return errorResult(`${prefix}${wrong.join("; and ")}.${notes}\n\n${advice}`);
  }
}
