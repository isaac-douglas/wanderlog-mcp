/** How a block is named back to the user. */
import { nonEmpty } from "../guards.js";
import { deltaPlainText } from "../rich-text.js";
import type { Block, RichText } from "../types.js";
import { isChecklistBlock } from "../types.js";
import { describeBlock } from "./booking.js";

export const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

function short(text: string): string {
  const line = flat(text);
  return line.length > 40 ? `${line.slice(0, 37)}…` : line;
}

/** The words a note or checklist can be found by; its own name for it first. */
export function words(block: Block): string[] {
  if (block.type === "note") return [deltaPlainText((block as { text?: RichText }).text)];
  if (!isChecklistBlock(block)) return [];
  return [block.title ?? "", ...block.items.map((item) => deltaPlainText(item.text))];
}

/** A note or checklist by its words, when it has any. */
export function wordName(block: Block): string | undefined {
  const [title, firstItem = ""] = words(block);
  const known = short(nonEmpty(title) ?? firstItem);
  return known ? `${block.type} "${known}"` : undefined;
}

/** As replies and lists name an item: a place or booking with what tells it from its like. */
export function blockName(block: Block): string {
  return wordName(block) ?? describeBlock(block);
}
