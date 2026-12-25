/** A list's or day's own note: `section.text`, as the website stores it. */
import type { Json0Op } from "../ot/apply.js";
import {
  composeDelta,
  deltaOps,
  deltaPlainText,
  isRichText,
  richTextEdit,
  toDelta,
} from "../rich-text.js";
import type { Section } from "../types.js";
import { buildNoteDelta, buildNoteReplaceDelta, normalizeNote } from "./shared.js";
import { quoted } from "./tool-result.js";

export const SECTION_NOTE_HELP =
  'shown above its items. Replaces the note there; "" clears it. Markdown as in wanderlog_add_note.';

/** Whether writing `note` over `stored` would leave it as it is, formatting included. */
export function noteAlreadyReads(stored: unknown, note: string): boolean {
  const held = deltaOps(toDelta(stored));
  if (!isRichText(stored)) return normalizeNote(note) === "";
  const written = composeDelta(held, buildNoteReplaceDelta(toDelta(stored), note));
  return JSON.stringify(written) === JSON.stringify(composeDelta(held, []));
}

export function sectionNoteOps(index: number, section: Section, note: string): Json0Op[] {
  const stored: unknown = section.text;
  if (noteAlreadyReads(stored, note)) return [];
  const path = ["itinerary", "sections", index, "text"];
  if (isRichText(stored)) {
    return [richTextEdit(path, stored, buildNoteReplaceDelta(toDelta(stored), note))];
  }
  const op: Json0Op = { p: path, oi: buildNoteDelta(note) };
  if ("text" in section) op.od = stored;
  return [op];
}

/** How a reply says what the note is now. */
export function noteNow(section: Section | undefined): string {
  const now = quoted(deltaPlainText(section?.text));
  return now ? `Its note now reads: "${now}"` : "Its note is now empty.";
}
