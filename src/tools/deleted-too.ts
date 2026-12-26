import { isDeepStrictEqual } from "node:util";
import { oneLine } from "../guards.js";
import { describeBlock } from "../resolvers/booking.js";
import { deltaPlainText } from "../rich-text.js";
import type { Block, ChecklistBlock, NoteBlock, Section, TripPlan } from "../types.js";
import { describeSection } from "./shared.js";
import { quoted } from "./tool-result.js";

function named(block: Block): string {
  if (block.type === "note") {
    const { text } = block as NoteBlock;
    const words = oneLine(deltaPlainText(text));
    return words ? `a note "${quoted(words)}"` : "a blank note";
  }
  if (block.type === "checklist") {
    const title = oneLine((block as ChecklistBlock).title ?? "");
    return title ? `checklist "${title}"` : "a checklist";
  }
  return describeBlock(block);
}

// Real day sections may arrive without blocks, whatever the type says
const blocksOf = (section: { blocks?: Block[] }) => section.blocks ?? [];

const list = (names: string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${String(names.at(-1))}` : names[0];

/**
 * For the tools that delete a list or a day: what someone else put into it just before the
 * delete landed, which went with it. `was` is the section as the tool saw it, `justBefore` the
 * trip as the log shows it stood when the delete arrived, and `after` the trip now. The delete
 * is done by then, so anything that goes wrong here costs the sentences and nothing else.
 */
export function deletedToo(was: Section, justBefore?: TripPlan, after?: TripPlan): string {
  try {
    return sentences(was, justBefore, after);
  } catch {
    // The error could quote what is in the trip, so it is not logged
    console.error("[wanderdog] could not tell what else a delete took");
    return "";
  }
}

function sentences(was: Section, justBefore?: TripPlan, after?: TripPlan): string {
  const now = justBefore?.itinerary.sections.find((section) => section.id === was.id);
  if (!now) return "";
  const seen = new Map(blocksOf(was).map((block) => [block.id, block]));
  // Still in the trip, so moved and not deleted
  const still = new Set(after?.itinerary.sections.flatMap(blocksOf).map((block) => block.id));
  const blocks = blocksOf(now).filter((block) => !still.has(block.id));
  const added = blocks.filter((block) => !seen.has(block.id)).map(named);
  const changed = blocks
    .filter((block) => seen.has(block.id) && !isDeepStrictEqual(seen.get(block.id), block))
    .map(named);
  if (!isDeepStrictEqual(was.text, now.text)) changed.push("the note");

  const where = describeSection(was);
  const said: string[] = [];
  if (added.length > 0) {
    const they = added.length > 1 ? "they were" : "it was";
    said.push(
      ` Someone added ${String(list(added))} to ${where} at the same moment, so ${they} deleted too.`,
    );
  }
  if (changed.length > 0) {
    said.push(
      ` Someone changed ${String(list(changed))} in ${where} at the same moment, so the change was deleted too.`,
    );
  }
  return said.join("");
}
