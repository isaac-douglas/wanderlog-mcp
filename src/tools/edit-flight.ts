import { isRichText, richTextEdit, toDelta } from "../rich-text.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { WanderlogError, WanderlogValidationError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import { describeFlight, twinNote } from "../resolvers/booking.js";
import { retryAdvice } from "../resolvers/retry.js";
import { resolveFlightRef } from "../resolvers/flight-ref.js";
import { refuseNoName } from "../resolvers/place-ref.js";
import type { AirportEndpoint, FlightBlock, TripPlan } from "../types.js";
import { isFlightBlock } from "../types.js";
import {
  airportCodeSchema,
  flightDateSchema,
  flightTimeSchema,
  resolveAirport,
  validateFlightChronology,
} from "./flight-shared.js";
import {
  assertBlockAtPath,
  buildNoteDelta,
  buildNoteReplaceDelta,
  findBlockById,
  requireDate,
  submitOp,
} from "./shared.js";
import { runTool, quoted, textResult, type ToolResult } from "./tool-result.js";
import { titleText } from "../guards.js";

export const editFlightInputSchema = {
  trip_key: z.string().min(1).describe("The trip containing the flight."),
  flight: z
    .string()
    .min(1)
    .describe(
      "Which flight to edit: flight code ('UA3553', 'UA 3553'), route ('EWR-YYZ'), or ordinal in departure order ('1st flight', 'last flight'). Add 'on YYYY-MM-DD' to pick by departure date.",
    ),
  depart_airport: airportCodeSchema.optional().describe("New departure airport IATA code."),
  depart_date: flightDateSchema.optional().describe("New departure date (local)."),
  depart_time: flightTimeSchema.optional().describe("New departure time, 24h local."),
  arrive_airport: airportCodeSchema.optional().describe("New arrival airport IATA code."),
  arrive_date: flightDateSchema.optional().describe("New arrival date (local)."),
  arrive_time: flightTimeSchema.optional().describe("New arrival time, 24h local."),
  confirmation_number: z
    .string()
    .optional()
    .describe("New booking/confirmation number. Pass an empty string to clear it."),
  notes: z
    .string()
    .optional()
    .describe("Replace the flight's notes with this text. Pass an empty string to clear them."),
};

export const editFlightDescription = `
Updates an existing flight in a Wanderlog trip: departure/arrival airport, date, time,
confirmation number, or notes. Only the fields you pass change; everything else on the flight
(airline, traveler names, attachments, imported metadata) is preserved.

At least one field to change must be provided. If the flight reference matches more than one
flight, returns the candidates without making changes.
`.trim();

interface Args {
  trip_key: string;
  flight: string;
  depart_airport?: string | undefined;
  depart_date?: string | undefined;
  depart_time?: string | undefined;
  arrive_airport?: string | undefined;
  arrive_date?: string | undefined;
  arrive_time?: string | undefined;
  confirmation_number?: string | undefined;
  notes?: string | undefined;
}

type EndpointKey = "depart" | "arrive";

const EDITABLE_FIELDS = [
  "depart_airport",
  "depart_date",
  "depart_time",
  "arrive_airport",
  "arrive_date",
  "arrive_time",
  "confirmation_number",
  "notes",
] as const;

export async function editFlight(ctx: AppContext, args: Args): Promise<ToolResult> {
  return runTool(async () => {
    if (EDITABLE_FIELDS.every((field) => args[field] === undefined)) {
      throw new WanderlogValidationError(
        `At least one of ${EDITABLE_FIELDS.join(", ")} must be provided`,
      );
    }
    requireDate("depart_date", args.depart_date);
    requireDate("arrive_date", args.arrive_date);

    const result = await submitOp(ctx, args.trip_key, async (entry, submit) => {
      const trip = entry.snapshot;
      const match = resolveUniqueFlight(trip, args.flight, args.trip_key);
      const blockId = match.block.id;
      const block = assertBlockAtPath(trip, match.sectionIndex, match.blockIndex, blockId);
      if (!isFlightBlock(block)) {
        throw new WanderlogError(`Block ${String(blockId)} is no longer a flight`, "stale_target");
      }

      const nextDepart = mergeEndpoint(
        trip,
        block.depart,
        args.depart_airport,
        args.depart_date,
        args.depart_time,
      );
      const nextArrive = mergeEndpoint(
        trip,
        block.arrive,
        args.arrive_airport,
        args.arrive_date,
        args.arrive_time,
      );
      if (nextDepart.date && nextDepart.time && nextArrive.date && nextArrive.time) {
        validateFlightChronology(
          nextDepart.date,
          nextDepart.time,
          nextArrive.date,
          nextArrive.time,
        );
      }

      const blockPath = ["itinerary", "sections", match.sectionIndex, "blocks", match.blockIndex];
      const ops: Json0Op[] = [
        ...endpointOps(blockPath, block, "depart", nextDepart),
        ...endpointOps(blockPath, block, "arrive", nextArrive),
        ...confirmationOps(blockPath, block, args.confirmation_number),
        ...notesOps(blockPath, block, args.notes),
      ];
      // Read before the edit, which makes it differ from its twins
      const twins = twinNote(trip, block);
      if (ops.length === 0) {
        return {
          tripTitle: titleText(trip.title),
          label: describeFlight(block),
          changed: false,
          twins,
        };
      }
      await submit(ops);

      const updated = findBlockById(entry.snapshot, blockId)?.block;
      if (!updated || !isFlightBlock(updated)) {
        throw new WanderlogError("Updated flight could not be verified", "stale_target");
      }
      const label = describeFlight(updated);
      const arrive = [updated.arrive?.date, updated.arrive?.time].filter(Boolean).join(" ");
      const conf = updated.confirmationNumber ? ` · conf. ${updated.confirmationNumber}` : "";
      return {
        tripTitle: titleText(entry.snapshot.title),
        label: `${label}${arrive ? ` → ${arrive}` : ""}${conf}`,
        changed: true,
        twins,
      };
    });

    const text = result.changed
      ? `Updated flight in "${result.tripTitle}" · ${result.label}.${result.twins}`
      : `Flight ${result.label} in "${result.tripTitle}" already has those values; nothing changed.`;
    const { notes } = args;
    if (!result.changed || notes === undefined) return textResult(text);
    return textResult(`${text} Notes now: "${quoted(notes)}"`);
  });
}

function resolveUniqueFlight(trip: TripPlan, ref: string, tripKey: string) {
  refuseNoName(trip, ref, isFlightBlock);
  const resolved = resolveFlightRef(trip, ref);
  if (resolved.kind === "none") {
    throw new WanderlogError(
      `No flight matching "${ref}" found in "${titleText(trip.title)}"`,
      "flight_ref_not_found",
      {
        hint: "Refer to the flight by code ('UA3553'), route ('EWR-YYZ'), or ordinal ('1st flight').",
        followUps: [
          `Call wanderlog_get_trip with trip_key "${tripKey}" to see the trip's flights.`,
        ],
      },
    );
  }
  if (resolved.kind === "ambiguous") {
    const { notes, advice } = retryAdvice(trip, resolved.candidates, ref, (tried) =>
      resolveFlightRef(trip, tried),
    );
    const candidates = resolved.candidates
      .map(
        (candidate, index) =>
          `  ${String(index + 1)}. ${describeFlight(candidate.block)}${String(notes[index])}`,
      )
      .join("\n");
    throw new WanderlogValidationError(
      `The flight reference "${ref}" is ambiguous:\n${candidates}`,
      advice ??
        `Retry with a flight code, an ordinal prefix such as "1st ${ref}", or "${ref} on YYYY-MM-DD".`,
    );
  }
  return resolved.match;
}

function mergeEndpoint(
  trip: TripPlan,
  existing: AirportEndpoint | undefined,
  airport: string | undefined,
  date: string | undefined,
  time: string | undefined,
): AirportEndpoint {
  // Spreading a string would write it back a letter at a time
  const next: AirportEndpoint = typeof existing === "object" ? { ...existing } : {};
  if (date !== undefined) next.date = date;
  if (time !== undefined) next.time = time;
  if (airport !== undefined && existing?.airport?.iata?.toUpperCase() !== airport.toUpperCase()) {
    next.airport = resolveAirport(trip, airport);
  }
  return next;
}

function endpointOps(
  blockPath: (string | number)[],
  block: FlightBlock,
  key: EndpointKey,
  next: AirportEndpoint,
): Json0Op[] {
  // Unchecked network data: the type says AirportEndpoint, but verify
  const existing: unknown = block[key];
  if (!existing || typeof existing !== "object") {
    const op: Json0Op = { p: [...blockPath, key], oi: next };
    if (key in block) op.od = existing ?? null;
    return Object.keys(next).length > 0 ? [op] : [];
  }
  const ops: Json0Op[] = [];
  const stored = new Map<string, unknown>(Object.entries(existing));
  for (const field of ["date", "time", "airport"] as const) {
    const value = next[field];
    if (value === undefined || value === stored.get(field)) continue;
    const op: Json0Op = { p: [...blockPath, key, field], oi: value };
    if (stored.has(field)) op.od = stored.get(field);
    ops.push(op);
  }
  return ops;
}

function confirmationOps(
  blockPath: (string | number)[],
  block: FlightBlock,
  confirmation: string | undefined,
): Json0Op[] {
  if (confirmation === undefined) return [];
  const value = confirmation.trim();
  const path = [...blockPath, "confirmationNumber"];
  const hasExisting = "confirmationNumber" in block;
  if ((block.confirmationNumber ?? "") === value) return [];
  if (!value) return hasExisting ? [{ p: path, od: block.confirmationNumber }] : [];
  const op: Json0Op = { p: path, oi: value };
  if (hasExisting) op.od = block.confirmationNumber;
  return [op];
}

function notesOps(
  blockPath: (string | number)[],
  block: FlightBlock,
  notes: string | undefined,
): Json0Op[] {
  if (notes === undefined) return [];
  const path = [...blockPath, "text"];
  if (isRichText(block.text)) {
    const change = buildNoteReplaceDelta(toDelta(block.text), notes);
    return [richTextEdit(path, block.text, change)];
  }
  const op: Json0Op = { p: path, oi: buildNoteDelta(notes) };
  if ("text" in block) op.od = block.text ?? null;
  return [op];
}
