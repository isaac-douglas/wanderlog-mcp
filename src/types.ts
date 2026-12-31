export interface PlaceGeometry {
  location: { lat: number; lng: number };
}

export interface PlaceData {
  name: string;
  place_id: string;
  geometry?: PlaceGeometry;
  formatted_address?: string;
  rating?: number;
  user_ratings_total?: number;
  website?: string;
  international_phone_number?: string;
  types?: string[];
  photo_urls?: string[];
  business_status?: string;
  opening_hours?: { weekday_text?: string[] };
  amenities?: Record<string, boolean>;
}

export interface HotelBooking {
  checkIn: string | null;
  checkOut: string | null;
  travelerNames: string[];
  confirmationNumber: string | null;
}

/** Quill-style rich text used for notes and place descriptions. */
export interface QuillDelta {
  ops?: {
    /** A string for text, or an object for an embed such as an image. */
    insert?: string | Record<string, unknown> | undefined;
    attributes?: { link?: string; [k: string]: unknown } | undefined;
  }[];
}

/** What a stored rich-text field can hold: a delta, or its ops alone. Read it with `deltaOps`. */
export type RichText = QuillDelta | NonNullable<QuillDelta["ops"]>;

export interface PlaceBlock {
  id: number;
  type: "place";
  place: PlaceData;
  text?: QuillDelta;
  hotel?: HotelBooking;
  startTime?: string;
  endTime?: string;
  imageKeys?: string[];
}

export interface NoteBlock {
  id: number;
  type: "note";
  text?: QuillDelta;
  addedBy?: { type: string; userId: number };
  attachments?: unknown[];
}

export interface ChecklistItem {
  id: number;
  checked?: boolean | null;
  text?: QuillDelta;
}

export interface ChecklistBlock {
  id: number;
  type: "checklist";
  items: ChecklistItem[];
  title?: string;
  addedBy?: { type: string; userId: number };
  attachments?: unknown[];
}

export interface AirportEndpoint {
  date?: string;
  time?: string;
  airport?: {
    name?: string;
    iata?: string;
    cityName?: string;
  };
}

export interface FlightBlock {
  id: number;
  type: "flight";
  flightInfo?: {
    airline?: { name?: string; iata?: string };
    number?: number | string;
  };
  depart?: AirportEndpoint;
  arrive?: AirportEndpoint;
  confirmationNumber?: string;
  travelerNames?: string[];
  addedBy?: { type: string; userId: number };
  text?: QuillDelta;
  attachments?: unknown[];
}

/**
 * Shared shape for ferry / bus / train legs. Endpoints normally carry a full
 * PlaceData, but `place` is optional because email-imported or partial blocks
 * may omit it — reads must tolerate its absence (invariant #1).
 */
export interface TransitEndpoint {
  place?: PlaceData;
  date?: string;
  time?: string;
}

export interface TransitBlock {
  id: number;
  type: "ferry" | "bus" | "train";
  carrier?: string;
  depart?: TransitEndpoint;
  arrive?: TransitEndpoint;
  confirmationNumber?: string;
  /** Present on email-imported blocks (esp. trains); not set by our tools. */
  travelerNames?: string[];
  addedBy?: { type: string; userId: number };
  text?: QuillDelta;
  attachments?: unknown[];
}

export interface RentalCarEndpoint {
  date?: string;
  time?: string;
  place?: PlaceData;
}

export interface RentalCarBlock {
  id: number;
  type: "rentalCar";
  pickUp?: RentalCarEndpoint;
  dropOff?: RentalCarEndpoint;
  confirmationNumber?: string;
  travelerNames?: string[];
  addedBy?: { type: string; userId: number };
  text?: QuillDelta;
  attachments?: unknown[];
}

/** Fallback for unknown block types we haven't mapped yet. */
export interface UnknownBlock {
  id: number;
  type: string;
}

export type Block =
  | PlaceBlock
  | NoteBlock
  | ChecklistBlock
  | FlightBlock
  | TransitBlock
  | RentalCarBlock
  | UnknownBlock;

export function isPlaceBlock(block: Block): block is PlaceBlock {
  return block.type === "place" && "place" in block && !!block.place;
}

export function isChecklistBlock(block: Block): block is ChecklistBlock {
  return block.type === "checklist" && "items" in block;
}

export function isFlightBlock(block: Block): block is FlightBlock {
  return block.type === "flight";
}

export function isTransitBlock(block: Block): block is TransitBlock {
  return block.type === "ferry" || block.type === "bus" || block.type === "train";
}

export function isRentalCarBlock(block: Block): block is RentalCarBlock {
  return block.type === "rentalCar";
}

/**
 * "textOnly", "normal", "hotels", "flights", "transit" and "rentalCars" are the
 * ones seen so far; Wanderlog may send others.
 */
export type SectionType = string;

export interface Section {
  id: number;
  type: SectionType;
  /** "placeList" or "dayPlan", or something Wanderlog added later. */
  mode: string;
  heading: string;
  date: string | null;
  blocks: Block[];
  text?: QuillDelta;
  placeMarkerColor?: string;
  placeMarkerIcon?: string;
}

/** Money sub-object on a budget expense: `{ amount, currencyCode }`. */
export interface ExpenseAmount {
  amount: number;
  currencyCode: string;
  [k: string]: unknown;
}

/**
 * A budget expense at `trip.itinerary.budget.expenses[]`. Only the fields we
 * read or edit are typed; the index signature preserves the many other fields
 * Wanderlog attaches (paidByUser, splitWith, blockId, …) so edits don't drop
 * them.
 */
export interface Expense {
  id: number;
  amount?: Partial<ExpenseAmount>;
  category?: string;
  description?: string;
  /** Transaction date (YYYY-MM-DD). */
  date?: string;
  /** Trip day the expense is grouped under — this is what the budget UI shows. */
  associatedDate?: string;
  [k: string]: unknown;
}

export interface Budget {
  expenses?: Expense[];
  [k: string]: unknown;
}

export interface Contributor {
  id: number;
  username: string;
  name?: string;
}

export interface Geo {
  id: number;
  name: string;
  stateName?: string | null;
  countryName?: string | null;
  latitude: number;
  longitude: number;
  popularity?: number;
  subcategory?: string;
  bounds?: [number, number, number, number];
}

/**
 * A stop in a trip's journal (travelogue). Each stop pins a place with a
 * timestamp and a rich-text entry; `media` holds uploaded photos. Only the
 * fields we read or edit are typed — the index signature preserves the rest.
 */
export interface JournalStop {
  id: number;
  type: string;
  title?: string;
  /** ISO datetime with a destination timezone offset, e.g. "2026-06-14T09:00+08:00". */
  dateTime?: string;
  place?: PlaceData;
  text?: QuillDelta;
  media?: unknown[];
  [k: string]: unknown;
}

export interface Journal {
  stops?: JournalStop[];
  summary?: string;
  [k: string]: unknown;
}

export interface TripPlan {
  id: number;
  key: string;
  editKey?: string;
  viewKey?: string;
  suggestKey?: string;
  title: string;
  userId: number;
  privacy: string;
  startDate: string;
  endDate: string;
  days: number;
  placeCount: number;
  headerImageKey?: string;
  contributors?: Contributor[];
  editors?: Contributor[];
  itinerary: {
    sections: Section[];
    options?: unknown;
    budget?: Budget;
    journal?: Journal;
  };
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface TripPlanSummary {
  id: number;
  key: string;
  title: string;
  startDate?: string;
  endDate?: string;
  placeCount?: number;
  user?: Contributor;
  editedAt?: string;
  openedAt?: string;
  headerImageKey?: string;
  viewCount?: number;
  keyType?: string;
}

export interface User {
  id: number;
  username: string;
  name?: string;
  email?: string;
}

export interface PlaceSuggestion {
  description: string;
  place_id: string;
  structured_formatting?: {
    main_text?: string;
    secondary_text?: string;
  };
  types?: string[];
}

export interface GuideAuthor {
  id: number;
  username: string;
  name: string;
  profilePictureKey?: string | null;
  visitGeosCount?: number;
  countriesCount?: number;
  showProfileProBadge?: boolean;
  isProUser?: boolean;
}

export interface WanderlogGuide {
  id: number;
  keyType: string;
  key: string;
  journalKey?: string;
  type: string;
  title: string;
  user: GuideAuthor;
  editedAt?: string;
  isPrimary?: boolean;
  placeCount?: number;
  journalStopCount?: number;
  openedAt?: string | null;
  headerImageKey?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  viewCount?: number;
  likeCount?: number;
  commentCount?: number | null;
  collaborators?: GuideAuthor[];
  distinction?: string;
  itemType?: string;
  authorBlurb?: string;
  isDraft?: boolean;
  topImageKeys?: string[];
  imageCount?: number | null;
}

export interface GeoWithGoodGuides {
  id: number;
  name: string;
  stateName?: string | null;
  countryName?: string | null;
  depth?: number;
  latitude?: number;
  longitude?: number;
  parentId?: number | null;
  popularity?: number;
  subcategory?: string;
  bounds?: [number, number, number, number];
  imageKey?: string | null;
  countryCode?: string | null;
}

export interface GuidesForGeoResponse {
  geo: GeoWithGoodGuides;
  guides: WanderlogGuide[];
}

export interface GuideGeoRef {
  geo_id: number;
  name: string;
  state?: string;
  country: string | null;
  subcategory: string | null;
}

export interface GuideSummary {
  guide_key: string;
  title: string;
  author: string;
  place_count: number | null;
  view_count: number | null;
  like_count: number | null;
  blurb: string | null;
  url: string;
  edited_at: string | null;
  author_name?: string;
  profile_picture_url?: string | null;
  distinction?: string | null;
  header_image_url?: string | null;
}

export interface LodgingId {
  type: string;
  lodgingId: string;
}

export interface LodgingImage {
  url: string;
  thumbnailUrl: string;
}

export interface LodgingPriceRate {
  amount: number;
  currencyCode: string;
  /** For the whole stay. */
  total?: { amount?: number; currencyCode?: string } | null;
  isTotalBeforeTaxes?: boolean;
  source?: string;
  /** What `amount` is for: "nightly" or "monthly". */
  frequency?: string;
  site: string;
  bookingUrl?: string | null;
  hasFreeCancellation?: boolean;
  hasMemberDeal?: boolean;
  nightlyStrikethrough?: number | { amount?: number; currencyCode?: string } | null;
}

/** Each amenity Wanderlog returns is an object, not a plain string. */
export interface LodgingAmenity {
  name: string;
  category: string | null;
}

export interface LodgingInfo {
  id: LodgingId;
  name: string;
  /** The vendor's own score, whose scale goes by its source. */
  rating?: { source: string; value: number } | null;
  /** Wanderlog's score, out of 10. */
  wanderlogRating?: number | null;
  ratingCount?: number;
  location: { latitude: number; longitude: number };
  images?: LodgingImage[];
  /** Array of amenity objects. lodgingType/accommodationType are absent in Google-sourced data. */
  amenities?: LodgingAmenity[];
  hotelClass?: number;
  lodgingType?: string;
  accommodationType?: string;
}

export interface LodgingOffer {
  lodging: LodgingInfo;
  offerId?: string;
  source?: string;
  priceRate?: LodgingPriceRate;
  priceRates?: LodgingPriceRate[];
  includesDueAtPropertyFees?: boolean;
}

export interface LodgingSearchResponse {
  isComplete: boolean;
  offers: LodgingOffer[];
}

export interface HotelDeal {
  vendor: string;
  price: number | null;
  currency: string;
  /** What `price` is for, where Wanderlog says. */
  per: "night" | "month" | null;
  /** A monthly price as a night's for one room, to compare by: null where no total tells it. */
  nightly?: number | null;
  total: { amount: number; currency: string; before_taxes: boolean } | null;
  /** The share taken off the price struck through; 0 without one. */
  discount: number;
  url: string | null;
  free_cancellation: boolean;
  member_deal: boolean;
}

export interface HotelOffer {
  name: string;
  url: string;
  rating: number | null;
  /** What `rating` is out of; null where that is not known. */
  rating_scale: number | null;
  /** `rating` out of 10, to compare by; null with no known scale. */
  score: number | null;
  rating_count: number | null;
  /** Of the prices in `currency`; null when the offer has none. */
  price_min: number | null;
  price_max: number | null;
  currency: string;
  location: { lat: number; lng: number };
  thumbnail: string | null;
  deals: HotelDeal[];
  // metadata fields (always populated; concise mode strips them before wire output)
  amenities: string[];
  hotel_class: number | null;
  lodging_type: string | null;
  accommodation_type: string | null;
}

export interface HotelGeo {
  geo_id: number;
  name: string;
  state?: string;
  country: string | null;
  bounds: [number, number, number, number] | null;
}

export interface HotelPriceBucket {
  min: number;
  max: number | null;
  count: number;
}

export interface HotelAvailableFilters {
  hotel_classes: Record<string, number>;
  amenities: Record<string, number>;
  lodging_types: Record<string, number>;
  accommodation_types: Record<string, number>;
  sources: Record<string, number>;
  price_buckets: HotelPriceBucket[];
}

export interface HotelSearchResult {
  geo: HotelGeo;
  alternative_geos: HotelGeo[];
  currency: string;
  complete: boolean;
  /** Offers that match the filters. */
  total_results: number;
  /** Offers Wanderlog sent, before the filters applied here. */
  found_results: number;
  returned: number;
  /** Filters this server checked. */
  applied_filters: Record<string, unknown>;
  /** Filters only passed to Wanderlog. */
  passed_filters: Record<string, unknown>;
  unknown_scale_left_out: number;
  other_currency: number;
  /** A price band was sent to Wanderlog. */
  band_sent: boolean;
  available_filters: HotelAvailableFilters;
  offers: HotelOffer[];
}
