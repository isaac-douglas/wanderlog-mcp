import { deltaToMarkdown } from "../rich-text.js";
import type {
  Block,
  ChecklistBlock,
  ChecklistItem,
  FlightBlock,
  NoteBlock,
  PlaceBlock,
  PlaceData,
  RentalCarBlock,
  Section,
  TransitBlock,
  TripPlan,
  TripPlanSummary,
} from "../types.js";
import { defined, nonEmpty, oneLine, titleText } from "../guards.js";

export type ResponseFormat = "concise" | "detailed";

/** What a concise view has left out, so that it can say so. */
class Omitted {
  notes = 0;
  items = 0;
}

export function formatTripList(trips: TripPlanSummary[], format: ResponseFormat): string {
  if (trips.length === 0) return "No trips found in this account.";

  if (format === "concise") {
    return trips
      .map((t) => {
        const dates = t.startDate && t.endDate ? ` · ${t.startDate} → ${t.endDate}` : "";
        const places = t.placeCount != null ? ` · ${counted(t.placeCount, "place")}` : "";
        return `• ${titleText(t.title)}${dates}${places} [key: ${t.key}]`;
      })
      .join("\n");
  }

  return trips
    .map((t) => {
      const lines = [
        `Title:    ${titleText(t.title)}`,
        `Key:      ${t.key}`,
        `ID:       ${String(t.id)}`,
      ];
      if (t.startDate || t.endDate) {
        lines.push(`Dates:    ${t.startDate ?? "?"} → ${t.endDate ?? "?"}`);
      }
      if (t.placeCount != null) lines.push(`Places:   ${String(t.placeCount)}`);
      if (t.user) lines.push(`Owner:    ${oneLine(t.user.username)}`);
      if (t.editedAt) lines.push(`Edited:   ${t.editedAt}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

/** A guide is someone else's published trip, whose key and id are not the reader's to use. */
export function formatTrip(
  trip: TripPlan,
  format: ResponseFormat,
  dayFilter?: Section,
  isGuide = false,
): string {
  const omitted = new Omitted();
  if (dayFilter) return formatDay(trip, dayFilter, format, omitted) + omittedNotice(omitted);

  const parts: string[] = [formatTripHeader(trip, format, isGuide)];

  for (const section of trip.itinerary.sections) {
    const rendered = renderSection(section, format, omitted);
    if (rendered) parts.push("", rendered);
  }

  return parts.join("\n") + omittedNotice(omitted);
}

function omittedNotice({ notes, items }: Omitted): string {
  const left = [
    notes > 0 ? `the end of ${counted(notes, "note")} (marked …)` : "",
    items > 0 ? counted(items, "checklist item") : "",
  ].filter(Boolean);
  if (left.length === 0) return "";
  return `\n\n(This concise view left out ${left.join(" and ")}. Set response_format to "detailed" to see everything.)`;
}

export function counted(n: number, noun: string): string {
  return `${String(n)} ${noun}${n === 1 ? "" : "s"}`;
}

function renderSection(section: Section, format: ResponseFormat, omitted: Omitted): string | null {
  if (section.mode === "dayPlan" && section.date) {
    return renderDaySection(section, format, omitted);
  }

  const sectionText = section.text ? trimNote(deltaToMarkdown(section.text)) : "";
  const blockLines = formatBlockLines(blocksOf(section), format, omitted);

  if (!sectionText && blockLines.length === 0) return null;

  const icon = sectionIcon(section);
  const heading = nonEmpty(headingOf(section)) ?? sectionDefaultHeading(section);
  const parts = [`${icon} ${heading}`];
  if (sectionText) parts.push(sectionText);
  if (blockLines.length > 0) {
    parts.push(blockLines.map((l) => `  • ${l}`).join("\n"));
  }
  return parts.join("\n");
}

function renderDaySection(section: Section, format: ResponseFormat, omitted: Omitted): string {
  const label = formatDayLabel(section);
  // Blank notes leave no line, so emptiness is judged on the lines
  const lines = dayLines(section, format, omitted);
  if (lines.length === 0) {
    return `📅 ${label}\n  (no plans)`;
  }
  return `📅 ${label}\n${lines.map((l) => `  • ${l}`).join("\n")}`;
}

/** A day's own text, then its blocks. */
function dayLines(section: Section, format: ResponseFormat, omitted: Omitted): string[] {
  const own = section.text ? formatNoteBlock(section, format, omitted) : null;
  return [...(own ? [own] : []), ...formatBlockLines(section.blocks, format, omitted)];
}

function formatBlockLines(blocks: Block[], format: ResponseFormat, omitted: Omitted): string[] {
  return blocks.map((b) => formatBlockLine(b, format, omitted)).filter(Boolean) as string[];
}

// The parameter types below claim less than types.ts does: real trips are not
// guaranteed to carry every field.
function blocksOf(section: { blocks?: Block[] }): Block[] {
  return section.blocks ?? [];
}

function headingOf(section: { heading?: string }): string {
  return oneLine(section.heading ?? "");
}

function sectionIcon(section: Section): string {
  switch (section.type) {
    case "hotels":
      return "🏨";
    case "flights":
      return "✈";
    case "transit":
      return "🚆";
    case "rentalCars":
      return "🚗";
    case "textOnly":
      return "📝";
    default:
      return "📌";
  }
}

function sectionDefaultHeading(section: Section): string {
  switch (section.type) {
    case "hotels":
      return "Hotels";
    case "flights":
      return "Flights";
    case "transit":
      return "Transit";
    case "rentalCars":
      return "Rental cars";
    case "textOnly":
      return "Notes";
    default:
      return "(untitled)";
  }
}

// The forwarding address is left to its own tool: whoever has it can add to the trip
function formatTripHeader(trip: TripPlan, format: ResponseFormat, isGuide: boolean): string {
  // A guide, or a trip without dates, may send null for any of these
  const { startDate, endDate, days, placeCount, privacy } = trip as Partial<
    Record<"startDate" | "endDate" | "privacy", string | null> &
      Record<"days" | "placeCount", number | null>
  >;
  const base = [
    titleText(trip.title),
    dateRange(startDate, endDate),
    days ? counted(days, "day") : "",
    placeCount == null ? "" : counted(placeCount, "place"),
  ]
    .filter(Boolean)
    .join(" · ");
  if (format === "concise") return base;

  const ids = isGuide ? [] : [`Key: ${trip.key}`, `ID: ${String(trip.id)}`];
  const extras: string[] = [base, ...ids];
  if (privacy) extras.push(`Privacy: ${privacy}`);
  const contributorNames = trip.contributors?.map((c) => oneLine(c.username)).join(", ");
  if (contributorNames) extras.push(`Contributors: ${contributorNames}`);
  return extras.join("\n");
}

function dateRange(start: string | null | undefined, end: string | null | undefined): string {
  if (start && end) return `${start} → ${end}`;
  if (start) return `from ${start}`;
  return end ? `until ${end}` : "";
}

function formatDay(
  trip: TripPlan,
  section: Section,
  format: ResponseFormat,
  omitted: Omitted,
): string {
  const label = formatDayLabel(section);
  const header = `${titleText(trip.title)} — ${label}`;
  const lines = dayLines(section, format, omitted);
  if (lines.length === 0) {
    return `${header}\n(no plans for this day yet)`;
  }
  return `${header}\n${lines.map((l) => `• ${l}`).join("\n")}`;
}

/**
 * Renders any block as a single line. Never throws on unknown shapes —
 * falls back to a best-effort description.
 */
export function formatBlockLine(
  block: Block,
  format: ResponseFormat,
  omitted = new Omitted(),
): string | null {
  try {
    switch (block.type) {
      case "place":
        return formatPlaceBlock(block as PlaceBlock, format, omitted);
      case "note":
        return formatNoteBlock(block as NoteBlock, format, omitted);
      case "checklist":
        return formatChecklistBlock(block as ChecklistBlock, format, omitted);
      case "flight":
        return formatFlightBlock(block as FlightBlock, format, omitted);
      case "train":
      case "ferry":
      case "bus":
        return formatTransitBlock(block as TransitBlock, format, omitted);
      case "rentalCar":
        return formatRentalCarBlock(block as RentalCarBlock, format, omitted);
      default:
        return formatUnknownBlock(block);
    }
  } catch {
    return `${block.type} (malformed)`;
  }
}

function formatPlaceBlock(
  block: Omit<PlaceBlock, "place"> & { place?: PlaceData },
  format: ResponseFormat,
  omitted: Omitted,
): string | null {
  const noteMarkdown = trimNote(deltaToMarkdown(block.text));
  const inlineNote = noteMarkdown.replace(/\s+/g, " ").trim();
  const hasNote = inlineNote.length > 0;
  // A place with no name is listed only for the note on it
  const p: Partial<PlaceData> = block.place ?? {};
  const name = nonEmpty(oneLine(p.name ?? "")) ?? (hasNote ? "(unnamed place)" : "");
  if (!name) return null;

  const time = block.startTime
    ? `${formatTime(block.startTime)}${block.endTime ? `–${formatTime(block.endTime)}` : ""} `
    : "";

  if (format === "concise") {
    const rating = p.rating ? ` ★${String(p.rating)}` : "";
    const stay = stayDates(block, "out").join(", ");
    const hotel = stay ? ` (${stay})` : "";
    const note = hasNote ? `\n    📝 ${shorten(inlineNote, 120, omitted)}` : "";
    return `${time}${name}${rating}${hotel}${note}`;
  }

  const parts = [`${time}${name}`];
  if (p.rating) {
    const count = p.user_ratings_total;
    // Loose on purpose: Wanderlog may send null
    const reviews = count == null ? "" : ` (${String(count)} reviews)`;
    parts.push(`★${String(p.rating)}${reviews}`);
  }
  if (p.types?.length) parts.push(`[${p.types.slice(0, 3).join(", ")}]`);
  if (p.formatted_address) parts.push(p.formatted_address);
  if (p.international_phone_number) parts.push(p.international_phone_number);
  const stay = stayDates(block, "check-out").join(" → ");
  if (stay) parts.push(stay);
  if (block.hotel?.confirmationNumber) parts.push(`conf. ${block.hotel.confirmationNumber}`);
  if (hasNote) {
    parts.push(`📝 ${indentLines(noteMarkdown)}`);
  }
  return parts.join(" · ");
}

/** A hotel's dates, either of which Wanderlog may leave unset. */
function stayDates({ hotel }: { hotel?: PlaceBlock["hotel"] }, out: string): string[] {
  return [
    hotel?.checkIn ? `check-in ${hotel.checkIn}` : "",
    hotel?.checkOut ? `${out} ${hotel.checkOut}` : "",
  ].filter(Boolean);
}

/** Cuts at a grapheme boundary, so that no emoji is split, and counts the cut. */
function shorten(text: string, limit: number, omitted: Omitted): string {
  if (text.length <= limit) return text;
  omitted.notes++;
  const at = limit - 3;
  const boundary = defined(new Intl.Segmenter().segment(text).containing(at)).index;
  return `${text.slice(0, boundary)}…`;
}

function formatNoteBlock(
  block: { text?: NoteBlock["text"] },
  format: ResponseFormat,
  omitted: Omitted,
): string | null {
  const text = trimNote(deltaToMarkdown(block.text));
  if (!text) return null;
  if (format === "concise") {
    return `📝 ${shorten(text.replace(/\s+/g, " "), 200, omitted)}`;
  }
  return `📝 ${indentLines(text)}`;
}

/** Trims a note without eating the indentation of a nested first list item. */
function trimNote(text: string): string {
  return text.replace(/^\s*\n/, "").trimEnd();
}

/**
 * Detailed output keeps a note's line breaks so it can be edited and written
 * back without collapsing its layout.
 */
function indentLines(text: string): string {
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n/g, "\n      ");
}

function formatChecklistBlock(
  block: Omit<ChecklistBlock, "items"> & { items?: ChecklistItem[] },
  format: ResponseFormat,
  omitted: Omitted,
): string | null {
  const items = block.items ?? [];
  if (items.length === 0 && !block.title) return null;

  const titlePrefix = block.title ? `${oneLine(block.title)}: ` : "";

  if (format === "concise") {
    const checked = items.filter((i) => i.checked).length;
    omitted.items += Math.max(items.length - 5, 0);
    const itemPreviews = items.slice(0, 5).map((i) => {
      const mark = i.checked ? "[x]" : "[ ]";
      const text = deltaToMarkdown(i.text).replace(/\s+/g, " ").trim();
      return `${mark} ${text || "(empty)"}`;
    });
    const suffix = items.length > 5 ? ` (+${String(items.length - 5)} more)` : "";
    const progress = items.length > 0 ? ` [${String(checked)}/${String(items.length)}]` : "";
    return `☑ ${titlePrefix}${itemPreviews.join(", ")}${suffix}${progress}`;
  }

  const lines = items.map((i) => {
    const mark = i.checked ? "[x]" : "[ ]";
    const text = deltaToMarkdown(i.text).replace(/\s+/g, " ").trim();
    return `  ${mark} ${text || "(empty)"}`;
  });
  const checked = items.filter((i) => i.checked).length;
  const progress = items.length > 0 ? ` [${String(checked)}/${String(items.length)}]` : "";
  return `☑ ${titlePrefix}${progress}\n${lines.join("\n")}`;
}

function formatFlightBlock(block: FlightBlock, format: ResponseFormat, omitted: Omitted): string {
  const airline = block.flightInfo?.airline?.iata ?? block.flightInfo?.airline?.name ?? "";
  const number = block.flightInfo?.number != null ? String(block.flightInfo.number) : "";
  const flightLabel = [airline, number].filter(Boolean).join(" ").trim() || "Flight";

  const from = formatAirport(block.depart);
  const to = formatAirport(block.arrive);
  const departDate = block.depart?.date ?? "";
  const departTime = block.depart?.time ? ` ${block.depart.time}` : "";
  const note = deltaToMarkdown(block.text).replace(/\s+/g, " ").trim();

  if (format === "concise") {
    const noteLine = note ? `\n    📝 ${shorten(note, 120, omitted)}` : "";
    return `✈ ${flightLabel} · ${from} → ${to}${departDate ? ` · ${departDate}${departTime}` : ""}${noteLine}`;
  }
  const parts = [
    `✈ ${flightLabel}`,
    `${from} → ${to}`,
    `${departDate}${departTime} → ${block.arrive?.date ?? ""}${block.arrive?.time ? ` ${block.arrive.time}` : ""}`,
  ];
  if (block.confirmationNumber) parts.push(`conf. ${block.confirmationNumber}`);
  if (block.travelerNames?.length) parts.push(`pax: ${block.travelerNames.join(", ")}`);
  if (note) parts.push(`📝 ${note}`);
  return parts.join(" · ");
}

const TRANSIT_ICON: Record<TransitBlock["type"], string> = { train: "🚆", ferry: "⛴", bus: "🚌" };

function formatTransitBlock(block: TransitBlock, format: ResponseFormat, omitted: Omitted): string {
  const icon = TRANSIT_ICON[block.type];
  const carrier = oneLine(block.carrier ?? block.type);
  const from = oneLine(block.depart?.place?.name ?? "?");
  const to = oneLine(block.arrive?.place?.name ?? "?");
  const departDate = block.depart?.date ?? "";
  const departTime = block.depart?.time ? ` ${block.depart.time}` : "";
  const note = deltaToMarkdown(block.text).replace(/\s+/g, " ").trim();

  if (format === "concise") {
    const noteLine = note ? `\n    📝 ${shorten(note, 120, omitted)}` : "";
    return `${icon} ${carrier} · ${from} → ${to}${departDate ? ` · ${departDate}${departTime}` : ""}${noteLine}`;
  }
  const parts = [
    `${icon} ${carrier}`,
    `${from} → ${to}`,
    `${departDate}${departTime} → ${block.arrive?.date ?? ""}${block.arrive?.time ? ` ${block.arrive.time}` : ""}`,
  ];
  if (block.confirmationNumber) parts.push(`conf. ${block.confirmationNumber}`);
  if (block.travelerNames?.length) parts.push(`pax: ${block.travelerNames.join(", ")}`);
  if (note) parts.push(`📝 ${note}`);
  return parts.join(" · ");
}

function formatRentalCarBlock(
  block: RentalCarBlock,
  format: ResponseFormat,
  omitted: Omitted,
): string {
  const note = deltaToMarkdown(block.text).replace(/\s+/g, " ").trim();
  const pickPlace = oneLine(block.pickUp?.place?.name ?? "?");
  const dropPlace = oneLine(block.dropOff?.place?.name ?? "?");
  const pick =
    `${block.pickUp?.date ?? ""}${block.pickUp?.time ? ` ${block.pickUp.time}` : ""}`.trim();
  const drop =
    `${block.dropOff?.date ?? ""}${block.dropOff?.time ? ` ${block.dropOff.time}` : ""}`.trim();

  if (format === "concise") {
    const noteLine = note ? `\n    📝 ${shorten(note, 120, omitted)}` : "";
    return `🚗 ${pickPlace} → ${dropPlace}${pick ? ` · ${pick} → ${drop}` : ""}${noteLine}`;
  }
  const parts = [
    `🚗 pick-up ${pickPlace}${pick ? ` ${pick}` : ""}`,
    `drop-off ${dropPlace}${drop ? ` ${drop}` : ""}`,
  ];
  if (block.confirmationNumber) parts.push(`conf. ${block.confirmationNumber}`);
  if (block.travelerNames?.length) parts.push(`pax: ${block.travelerNames.join(", ")}`);
  if (note) parts.push(`📝 ${note}`);
  return parts.join(" · ");
}

function formatUnknownBlock(block: { type?: string }): string {
  return `${block.type ?? "block"} (unsupported block type)`;
}

function formatAirport(endpoint: FlightBlock["depart"]): string {
  const iata = endpoint?.airport?.iata;
  const name = oneLine(endpoint?.airport?.cityName ?? endpoint?.airport?.name ?? "?");
  return iata ? `${name} (${iata})` : name;
}

function formatTime(iso: string): string {
  // ISO times like "2025-11-13T09:00:00Z" or "09:00" — keep it tolerant.
  const match = /(\d{2}:\d{2})/.exec(iso);
  return match ? defined(match[1]) : iso;
}

function formatDayLabel(section: Section): string {
  if (!section.date) return "Day";
  const date = new Date(`${section.date}T00:00:00Z`);
  const weekday = date.toLocaleDateString("en-US", {
    weekday: "short",
    timeZone: "UTC",
  });
  const monthDay = date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  const heading = headingOf(section);
  return heading ? `${weekday} ${monthDay} — ${heading}` : `${weekday} ${monthDay}`;
}
