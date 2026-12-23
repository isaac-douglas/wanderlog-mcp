import type { Config } from "../config.js";
import {
  codeSuffix,
  WanderlogAuthError,
  WanderlogError,
  WanderlogNetworkError,
  WanderlogNotFoundError,
} from "../errors.js";
import type {
  Geo,
  GeoWithGoodGuides,
  GuidesForGeoResponse,
  LodgingSearchResponse,
  PlaceData,
  PlaceSuggestion,
  TripPlan,
  TripPlanSummary,
  User,
} from "../types.js";

type Envelope<T> = { success?: boolean; error?: unknown } & T;

interface RequestOptions {
  body?: unknown;
  /** What a 404, or a refusal although signed in, means for this call. */
  missing?: () => WanderlogError;
}

/**
 * How an error names a request. The text of errors reaches logs, and a trip or view key is enough
 * to read a trip, so the key is left out, with the query and what was typed into a search.
 */
function endpoint(method: string, path: string): string {
  const bare = path.replace(/\?.*/, "");
  const named = bare
    .replace(/(\/api\/tripPlans\/)(?!home$|browse\/)[^/]+/, "$1{key}")
    .replace(/(\/api\/geo\/autocomplete\/).+/, "$1{query}");
  return `${method} ${named}`;
}

export class RestClient {
  /** True from a sign-in check that found no session until one that finds it. */
  sessionExpired = false;
  /** Resolves to why the sign-in check failed, or undefined when it passed. */
  private sessionCheck: Promise<unknown> | undefined;

  constructor(private readonly config: Config) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en",
      Cookie: this.config.cookieHeader,
      Origin: this.config.baseUrl,
      Referer: `${this.config.baseUrl}/`,
      "User-Agent": this.config.userAgent,
      ...extra,
    };
  }

  private async request<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<Envelope<T>> {
    const reply = await this.send<T>(method, path, opts);
    // Wanderlog refuses with HTTP 200, for a lapsed login and an unknown trip alike.
    // A delete cannot be taken back, so there an error without `success` refuses it too
    const refused =
      reply.success === false ||
      (method === "DELETE" &&
        reply.success !== true &&
        reply.error !== undefined &&
        reply.error !== null);
    if (refused) throw await this.refusal(method, path, opts.missing);
    return reply;
  }

  /** Why a call was refused. The reply's own error text is unchecked, so it is not read. */
  private async refusal(
    method: string,
    path: string,
    missing: RequestOptions["missing"],
  ): Promise<WanderlogError> {
    // Shared, so that calls refused together check the sign-in once
    this.sessionCheck ??= this.getUser()
      .then(
        () => undefined,
        (err: unknown) => err,
      )
      .finally(() => {
        this.sessionCheck = undefined;
      });
    const failure = await this.sessionCheck;
    if (failure instanceof WanderlogAuthError) return new WanderlogAuthError();

    const refused = `Wanderlog refused ${endpoint(method, path)}`;
    if (failure !== undefined) {
      return new WanderlogError(
        `${refused}, and whether the login is still valid could not be checked`,
        "refused",
        { followUps: ["Retry the same tool call in a moment."] },
      );
    }
    return (
      missing?.() ??
      new WanderlogError(refused, "refused", {
        hint: "Try again in a moment; if it keeps failing, check the arguments.",
      })
    );
  }

  private async send<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<Envelope<T>> {
    const url = `${this.config.baseUrl}${path}`;
    const named = endpoint(method, path);
    const init: Parameters<typeof fetch>[1] = {
      method,
      headers: this.headers(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      // Undefined, so no body, when there is none to send
      body: JSON.stringify(opts.body),
    };

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      throw new WanderlogNetworkError(`Request to ${named} failed${codeSuffix(err)}`);
    }

    if (response.status === 401) {
      throw new WanderlogAuthError();
    }
    // One thing may be forbidden to a valid login, so a 403 is read like any refusal: the sign-in
    // is checked before the cookie is blamed. On that check itself it means signed out
    if (response.status === 403) return { success: false } as Envelope<T>;
    if (response.status === 404) {
      throw opts.missing?.() ?? new WanderlogNotFoundError("Resource", named);
    }
    if (response.status >= 500) {
      throw new WanderlogError(
        `Wanderlog server error ${String(response.status)} on ${named}`,
        "upstream_error",
        "This is a Wanderlog server issue; try again in a moment.",
      );
    }
    if (!response.ok) {
      throw new WanderlogError(
        `Unexpected response ${String(response.status)} on ${named}`,
        "unexpected_status",
      );
    }

    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      throw new WanderlogNetworkError(`Request to ${named} failed${codeSuffix(err)}`);
    }
    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      // JSON.parse quotes the body, which might echo our headers, so its error is dropped
    }
    if (typeof reply !== "object" || reply === null) {
      throw new WanderlogError(`Failed to parse JSON from ${named}`, "parse_error");
    }
    return reply as Envelope<T>;
  }

  async getUser(): Promise<User> {
    // Not `request`: here a refusal is the answer, and the check after one comes through here
    try {
      const env = await this.send<{ user?: User | null }>("GET", "/api/user");
      if (env.success === false || typeof env.user?.id !== "number") {
        throw new WanderlogAuthError(
          "No user returned for current session — cookie may be invalid",
        );
      }
      this.sessionExpired = false;
      return env.user;
    } catch (err) {
      if (err instanceof WanderlogAuthError) this.sessionExpired = true;
      throw err;
    }
  }

  async listTrips(): Promise<TripPlanSummary[]> {
    const env = await this.request<{
      ownTripPlans?: TripPlanSummary[];
      friendsTripPlans?: TripPlanSummary[];
      friendsPrivateSharedTripPlans?: TripPlanSummary[];
    }>("GET", "/api/tripPlans/home");

    return [
      ...(env.ownTripPlans ?? []),
      ...(env.friendsPrivateSharedTripPlans ?? []),
      ...(env.friendsTripPlans ?? []),
    ];
  }

  async getTrip(tripKey: string): Promise<TripPlan> {
    const { tripPlan } = await this.getTripWithResources(tripKey);
    return tripPlan;
  }

  async getTripWithResources(tripKey: string): Promise<{ tripPlan: TripPlan; geos: Geo[] }> {
    const env = await this.request<{
      tripPlan?: TripPlan;
      resources?: { geos?: Geo[] };
    }>(
      "GET",
      `/api/tripPlans/${encodeURIComponent(tripKey)}?clientSchemaVersion=2&registerView=true`,
      { missing: () => new WanderlogNotFoundError("Trip", tripKey) },
    );
    if (!env.tripPlan) {
      throw new WanderlogNotFoundError("Trip", tripKey);
    }
    return { tripPlan: env.tripPlan, geos: env.resources?.geos ?? [] };
  }

  async searchPlacesAutocomplete(args: {
    input: string;
    sessionToken: string;
    location: { latitude: number; longitude: number };
    radius: number;
    language?: string;
  }): Promise<PlaceSuggestion[]> {
    const request = {
      input: args.input,
      sessiontoken: args.sessionToken,
      location: args.location,
      radius: args.radius,
      language: args.language ?? "en",
    };
    const qs = `request=${encodeURIComponent(JSON.stringify(request))}`;
    const env = await this.request<{ data?: (Partial<PlaceSuggestion> | null)[] }>(
      "GET",
      `/api/placesAPI/autocomplete/v2?${qs}`,
    );
    // The endpoint mixes in entries with no place_id. Callers take the first
    // result, so one of those ahead of a real place became "Place not found".
    return (env.data ?? []).filter(
      (p): p is PlaceSuggestion => typeof p?.place_id === "string" && p.place_id.length > 0,
    );
  }

  /**
   * Fetch Wanderlog-internal image keys for a place. The UI calls this before
   * inserting a place block and stores the returned keys on `block.imageKeys`.
   * Native apps (iOS/iPadOS) render images strictly from `imageKeys` — without
   * them, the block shows no thumbnail. Returns [] on failure so callers can
   * fall back to inserting the block without images.
   */
  async getPlacePhotos(place: PlaceData): Promise<string[]> {
    try {
      const env = await this.request<{ data?: string[] }>(
        "POST",
        `/api/placePhotos/${encodeURIComponent(place.place_id)}`,
        { body: { place } },
      );
      return Array.isArray(env.data) ? env.data : [];
    } catch {
      return [];
    }
  }

  async getPlaceDetails(placeId: string, language = "en"): Promise<PlaceData> {
    const env = await this.request<{ data?: PlaceData }>(
      "GET",
      `/api/placesAPI/getPlaceDetails/v2?placeId=${encodeURIComponent(placeId)}&language=${language}`,
      { missing: () => new WanderlogNotFoundError("Place", placeId) },
    );
    if (!env.data) {
      throw new WanderlogNotFoundError("Place", placeId);
    }
    return env.data;
  }

  async geoAutocomplete(query: string): Promise<
    {
      id: number;
      name: string;
      countryName?: string | null;
      stateName?: string;
      latitude: number;
      longitude: number;
      popularity?: number;
      bounds?: [number, number, number, number];
    }[]
  > {
    const env = await this.request<{
      data?: {
        id: number;
        name: string;
        countryName?: string | null;
        stateName?: string;
        latitude: number;
        longitude: number;
        popularity?: number;
        bounds?: [number, number, number, number];
      }[];
    }>("GET", `/api/geo/autocomplete/${encodeURIComponent(query)}`);
    return env.data ?? [];
  }

  async listGoodGuides(): Promise<GeoWithGoodGuides[]> {
    const env = await this.request<{ data?: GeoWithGoodGuides[] }>(
      "GET",
      "/api/geo/geosWithGoodGuides",
    );
    return env.data ?? [];
  }

  async getGuidesForGeo(geoId: number): Promise<GuidesForGeoResponse> {
    const env = await this.request<{ data?: { geoWithGoodGuides?: GuidesForGeoResponse } }>(
      "GET",
      `/api/tripPlans/browse/guides/${encodeURIComponent(String(geoId))}`,
      {
        missing: () => new WanderlogNotFoundError("Guides", String(geoId)),
      },
    );
    const data = env.data?.geoWithGoodGuides;
    if (!data) {
      throw new WanderlogNotFoundError("Guides", String(geoId));
    }
    return data;
  }

  async getGuideContent(viewKey: string): Promise<TripPlan> {
    const missing = () => new WanderlogNotFoundError("Guide", viewKey);
    const env = await this.request<{ tripPlan?: TripPlan }>(
      "GET",
      `/api/tripPlans/${encodeURIComponent(viewKey)}?clientSchemaVersion=2`,
      { missing },
    );
    if (!env.tripPlan) {
      throw missing();
    }
    return env.tripPlan;
  }

  async getGeo(geoId: number): Promise<{
    id: number;
    name: string;
    countryName?: string | null;
    bounds?: [number, number, number, number];
  }> {
    const env = await this.request<{
      data?: {
        id: number;
        name: string;
        countryName?: string | null;
        bounds?: [number, number, number, number];
      };
    }>("GET", `/api/geo/${encodeURIComponent(String(geoId))}/clientGeo`, {
      missing: () => new WanderlogNotFoundError("Geo", String(geoId)),
    });
    if (!env.data) {
      throw new WanderlogNotFoundError("Geo", String(geoId));
    }
    return env.data;
  }

  async searchLodgings(args: {
    geoId: number;
    bounds: [number, number, number, number];
    startDate: string;
    endDate: string;
    adultCount: number;
    roomCount: number;
    childrenAges: number[];
    sortBy: "ratings" | "price_low_to_high" | "price_high_to_low" | "deals";
    filters?: {
      priceRange?: [number, number] | null;
      hotelClasses?: number[] | null;
      minGuestRating?: number | null;
      propertyTypes?: {
        lodgingTypes?: string[] | null;
        accommodationTypes?: string[] | null;
      };
      hotelOrVacationRental?: "hotel" | "rental" | "both";
      amenities?: string[] | null;
      minBedsInRoom?: number | null;
      propertyName?: string;
      vacationRentalFilters?: { amenities?: string[] };
    };
    sources?: string[] | undefined;
  }): Promise<LodgingSearchResponse> {
    const body = {
      geoId: args.geoId,
      bounds: args.bounds,
      dates: { startDate: args.startDate, endDate: args.endDate },
      guests: {
        adultCount: args.adultCount,
        roomCount: args.roomCount,
        childrenAges: args.childrenAges,
      },
      sortBy: args.sortBy,
      filters: {
        priceRange: args.filters?.priceRange ?? null,
        hotelClasses: args.filters?.hotelClasses ?? null,
        minGuestRating: args.filters?.minGuestRating ?? null,
        propertyTypes: {
          lodgingTypes: args.filters?.propertyTypes?.lodgingTypes ?? null,
          accommodationTypes: args.filters?.propertyTypes?.accommodationTypes ?? null,
        },
        hotelOrVacationRental: args.filters?.hotelOrVacationRental ?? "both",
        amenities: args.filters?.amenities ?? null,
        minBedsInRoom: args.filters?.minBedsInRoom ?? null,
        propertyName: args.filters?.propertyName ?? "",
        vacationRentalFilters: {
          amenities: args.filters?.vacationRentalFilters?.amenities ?? [],
        },
      },
      sources: args.sources ?? ["airbnb", "expedia", "google", "kayak"],
    };
    const env = await this.request<{ data?: LodgingSearchResponse }>(
      "POST",
      "/api/lodging/searchLodgings",
      { body },
    );
    return env.data ?? { isComplete: true, offers: [] };
  }

  async createTrip(args: {
    geoIds: number[];
    startDate: string;
    endDate: string;
    title?: string | null;
    privacy?: "private" | "friends" | "public";
  }): Promise<{ key: string; viewKey: string; id: number; title: string }> {
    const env = await this.request<{
      data?: { key: string; viewKey: string; id: number; title: string };
    }>("POST", "/api/tripPlans", {
      body: {
        geoIds: args.geoIds,
        initialMapsPlaceIds: [],
        initialEmailId: null,
        type: "plan",
        startDate: args.startDate,
        endDate: args.endDate,
        privacy: args.privacy ?? "private",
        isMapEmbed: false,
        title: args.title ?? null,
        language: "en",
      },
    });
    if (!env.data) {
      throw new WanderlogError("Trip creation returned no data", "create_failed");
    }
    return env.data;
  }

  async setCurrencyPreference(currency: string): Promise<void> {
    await this.request("POST", "/api/sessionStore", {
      body: { key: "currencyPreference", value: currency },
    });
  }

  async deleteTrip(tripKey: string): Promise<void> {
    await this.request("DELETE", `/api/tripPlans/${encodeURIComponent(tripKey)}`, {
      missing: () =>
        new WanderlogError(`Wanderlog refused to delete trip '${tripKey}'`, "refused", {
          hint: "Check the trip list to see whether the trip is still there.",
          followUps: ["Call wanderlog_list_trips and look for the trip."],
        }),
    });
  }
}
