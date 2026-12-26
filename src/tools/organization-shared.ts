import { WanderlogNotFoundError, WanderlogValidationError, OWN_PLACES } from "../errors.js";
import { describeBlock } from "../resolvers/booking.js";
import { retryAdvice } from "../resolvers/retry.js";
import { resolveDay } from "../resolvers/day.js";
import { refuseUnclearPlace, resolvePlaceRef, type PlaceRefMatch } from "../resolvers/place-ref.js";
import type { PlaceBlock, Section, TripPlan } from "../types.js";
import { isPlaceBlock } from "../types.js";
import {
  describeSection,
  findDaySectionByDate,
  isSystemSection,
  resolveSectionRef,
  type SectionMatch,
} from "./shared.js";
import { defined, titleText, oneLine } from "../guards.js";

export type OrganizationTarget = SectionMatch & { label: string };

export function resolveOrganizationTarget(
  trip: TripPlan,
  args: { section?: string | undefined; day?: string | undefined },
): OrganizationTarget {
  const supplied = Number(args.section !== undefined) + Number(args.day !== undefined);
  if (supplied !== 1) {
    throw new WanderlogValidationError("Provide exactly one section/day target.");
  }

  if (args.day !== undefined) {
    const day = resolveDay(trip, args.day);
    const found = findDaySectionByDate(trip, day.date);
    if (!found) {
      throw new WanderlogValidationError(`Day "${args.day}" not found in trip.`);
    }
    return { ...found, label: `day ${found.section.date}` };
  }

  const ref = defined(args.section);
  const resolved = resolveSectionRef(trip, ref, true);
  if (resolved.kind === "none") {
    throw new WanderlogValidationError(
      `Section "${ref}" not found in trip "${titleText(trip.title)}". Use wanderlog_get_trip to see available sections.`,
    );
  }
  if (resolved.kind === "ambiguous") {
    throw new WanderlogValidationError(
      `Section reference "${ref}" is ambiguous: ${String(resolved.candidates.length)} sections have that heading. Rename the duplicate lists before retrying.`,
    );
  }
  if (resolved.match.section.mode === "dayPlan") {
    throw new WanderlogValidationError(
      `Section "${ref}" is a dated section. Use the day parameter instead.`,
    );
  }
  if (isSystemSection(resolved.match.section)) {
    throw new WanderlogValidationError(
      `Section "${ref}" is a system section and cannot be used as a custom place-list target.`,
    );
  }
  return {
    ...resolved.match,
    label: `section "${oneLine(resolved.match.section.heading || "(untitled)")}"`,
  };
}

export function resolvePlaceWithinSection(
  trip: TripPlan,
  sectionMatch: SectionMatch,
  placeRef: string,
): PlaceRefMatch & { block: PlaceBlock } {
  const scopedTrip = {
    ...trip,
    itinerary: { ...trip.itinerary, sections: [sectionMatch.section] },
  };
  refuseUnclearPlace(trip, placeRef);
  // Days and names are read against the whole trip, then only this section's places count
  const resolve = (ref: string) => resolvePlaceRef(scopedTrip, ref, trip);
  const resolved = resolve(placeRef);
  if (resolved.kind === "none") throw new WanderlogNotFoundError("Place", placeRef, OWN_PLACES);
  if (resolved.kind === "ambiguous") {
    const { notes, advice } = retryAdvice(scopedTrip, resolved.candidates, placeRef, resolve);
    const names = resolved.candidates
      .map((candidate, index) => {
        const name = describeBlock(candidate.block);
        return `${String(index + 1)}. ${name}${String(notes[index])}`;
      })
      .join("; ");
    throw new WanderlogValidationError(
      `Place reference "${placeRef}" is ambiguous within ${describeSection(sectionMatch.section)}: ${names}. ${advice ?? `Retry with an ordinal such as "1st ${placeRef}".`}`,
    );
  }
  if (!isPlaceBlock(resolved.match.block)) {
    throw new WanderlogValidationError(
      `"${placeRef}" identifies a ${resolved.match.block.type} block, not a place.`,
    );
  }
  return {
    ...resolved.match,
    sectionIndex: sectionMatch.index,
    section: sectionMatch.section,
    block: resolved.match.block,
  };
}

export function placeInsertionIndex(
  blocks: Section["blocks"],
  oneBasedPlacePosition: number,
): number {
  let seen = 0;
  for (const [index, block] of blocks.entries()) {
    if (!isPlaceBlock(block)) continue;
    seen += 1;
    if (seen === oneBasedPlacePosition) return index;
  }
  return blocks.length;
}

export function validatePosition(position: number, max: number, label: string): void {
  if (!Number.isInteger(position) || position < 1 || position > max) {
    throw new WanderlogValidationError(
      `${label} must be an integer from 1 to ${String(max)}; received ${String(position)}.`,
    );
  }
}
