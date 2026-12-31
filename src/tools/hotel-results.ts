// What this server makes of a lodging search's offers. Wanderlog's own order and filters are not
// gone by where the offers themselves can be: it sent unsorted prices and ignored a property name.
import { foldText } from "../resolvers/geo.js";
import type { HotelDeal, HotelOffer, LodgingInfo } from "../types.js";

/** What each source's scores are out of, as the website's bundle has it (docs/findings.md). */
const SCALES = new Map(
  Object.entries({
    google: 5,
    tripadvisor: 5,
    yelp: 5,
    kayak: 10,
    expedia: 5,
    hotelscom: 5,
    vrbo: 5,
    airbnb: 5,
    wanderlog: 10,
  }),
);

export function ratingOf(
  lodging: Pick<LodgingInfo, "rating" | "wanderlogRating">,
): Pick<HotelOffer, "rating" | "score"> & { scale: number | null } {
  // 0 reads as no score, not as the worst one
  const own = lodging.wanderlogRating ?? 0;
  const value = own > 0 ? own : (lodging.rating?.value ?? null);
  if (value === null) return { rating: null, scale: null, score: null };
  const source = own > 0 ? "wanderlog" : (lodging.rating?.source ?? "");
  const scale = SCALES.get(source.toLowerCase());
  // A score above its scale shows the table wrong for it: then no scale is claimed
  if (scale === undefined || value > scale) return { rating: value, scale: null, score: null };
  return { rating: value, scale, score: (value * 10) / scale };
}

/** What a deal's price is compared by: a night's price for one room. */
export function amountOf(deal: HotelDeal): number | null {
  return deal.nightly === undefined ? deal.price : deal.nightly;
}

/** The offer's lowest price, if it has one in `currency`. */
export function comparablePrice(offer: HotelOffer, currency: string): number | null {
  return (offer.currency || currency) === currency ? offer.price_min : null;
}

export interface HotelFilters {
  price_range?: [number, number] | undefined;
  min_guest_rating?: number | undefined;
  property_name?: string | undefined;
  hotel_classes?: number[] | undefined;
}

export function matches(offer: HotelOffer, filters: HotelFilters, currency: string): boolean {
  const { price_range, min_guest_rating, property_name, hotel_classes } = filters;
  if (price_range) {
    const price = comparablePrice(offer, currency);
    if (price === null || price < price_range[0] || price > price_range[1]) return false;
  }
  if (min_guest_rating) {
    if (offer.score === null || offer.score < min_guest_rating) return false;
  }
  if (property_name && !foldText(offer.name).includes(foldText(property_name))) return false;
  if (hotel_classes) {
    if (offer.hotel_class === null || !hotel_classes.includes(Math.floor(offer.hotel_class))) {
      return false;
    }
  }
  return true;
}

/** Ascending, with what has no value last in either direction. */
function byValue(a: number | null, b: number | null, direction: 1 | -1): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return (a - b) * direction;
}

export const markdown = (offer: HotelOffer) =>
  Math.max(0, ...offer.deals.map((deal) => deal.discount));

export type HotelSort = "ratings" | "price_low_to_high" | "price_high_to_low" | "deals";

/** Under this the site says "Few reviews", and a score says little. */
const FEW_REVIEWS = 20;

/** Whether the offer's score rests on too few reviews to rank by, or on none. */
const thin = (offer: HotelOffer) => offer.score === null || (offer.rating_count ?? 0) < FEW_REVIEWS;

export function compareOffers(
  sort: HotelSort,
  currency: string,
): (a: HotelOffer, b: HotelOffer) => number {
  switch (sort) {
    case "ratings":
      return (a, b) =>
        Number(thin(a)) - Number(thin(b)) ||
        byValue(a.score, b.score, -1) ||
        (b.rating_count ?? 0) - (a.rating_count ?? 0);
    case "deals":
      return (a, b) => markdown(b) - markdown(a);
    case "price_low_to_high":
    case "price_high_to_low": {
      const direction = sort === "price_low_to_high" ? 1 : -1;
      return (a, b) =>
        byValue(comparablePrice(a, currency), comparablePrice(b, currency), direction);
    }
  }
}
