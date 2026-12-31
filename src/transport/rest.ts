import type { Config } from "../config.js";
import { requestSignal } from "../cancellation.js";
import {
  codeSuffix,
  WanderlogAuthError,
  WanderlogError,
  WanderlogNetworkError,
  WanderlogSlowError,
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
  /** A POST that changes nothing. */
  readOnly?: boolean;
  /** Send a POST that changes nothing once more after a 502, 503 or 504. */
  resendOnGatewayError?: boolean;
  /** Others may be waiting for the answer, so one caller's cancelling must not stop it. */
  shared?: boolean;
  timeLimitMs?: number;
}

// Cold loads take 1-2 s and a hotel search about 11 s (docs/findings.md)
const TIME_LIMIT_MS = 20_000;
const SEARCH_TIME_LIMIT_MS = 45_000;
/** The waits before a GET is sent again after a 429 or 503 that names none. */
const RETRY_DELAYS_MS = [1_000, 2_000];
/** The wait before such a POST is sent again, when the reply names none. */
const GATEWAY_RETRY_MS = 1_000;
const GATEWAY_ERRORS = new Set([502, 503, 504]);
/** Asked to wait longer than this, the caller is told instead. */
const MAX_RETRY_WAIT_MS = 10_000;

/** What to say of a write whose outcome is unknown. Only the trip list shows a delete. */
function checkBeforeRepeating(method: string) {
  return {
    hint: "The change may or may not have gone through.",
    followUps: [
      method === "DELETE"
        ? "Call wanderlog_list_trips to see whether the trip is still there before repeating the call."
        : "Read the trip or the trip list to see whether it did before repeating the call.",
    ],
  };
}

/** What Retry-After asks for, given as seconds or as a date. */
function retryAfterMs(header: string | null): number | undefined {
  // With no header this reads "null", which is neither a count nor a date
  const value = String(header);
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? undefined : Math.max(ms, 0);
}

/** Waits, or until `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
    if (signal?.aborted) done();
  });
}

function rateLimited(
  method: string,
  named: string,
  asked: number | undefined,
  write: boolean,
): WanderlogError {
  const wait = asked === undefined ? "a minute" : `${String(Math.ceil(asked / 1000))} s`;
  return new WanderlogError(
    `Wanderlog is rate limiting requests (429 on ${named})`,
    "rate_limited",
    write
      ? {
          hint: `The change was turned away. Wait ${wait}, then check whether it is there before trying again.`,
          followUps: checkBeforeRepeating(method).followUps,
        }
      : `Wait ${wait}, then retry the same call.`,
  );
}

interface Reply {
  status: number;
  retryAfter: string | null;
  /** Read only from a 2xx, so there is none otherwise. */
  text: string | undefined;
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

/** One result of the text search: the fields the website reads, and an address if there is one. */
export interface TextSearchPlace {
  placeId: string;
  name: string;
  latitude?: number;
  longitude?: number;
  formattedAddress?: string;
  formatted_address?: string;
  vicinity?: string;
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
    const named = endpoint(method, path);
    const write = method !== "GET" && opts.readOnly !== true;
    const cancel = opts.shared ? undefined : requestSignal.getStore();
    const limit = opts.timeLimitMs ?? TIME_LIMIT_MS;
    const started = Date.now();
    /** The gateway error a POST is being sent again after. */
    let failed: Reply | undefined;

    for (let attempt = 0; ; attempt++) {
      if (cancel?.aborted) {
        throw new WanderlogError(
          `Request to ${named} was cancelled before it was sent`,
          "cancelled",
        );
      }
      let answer: Reply;
      try {
        // A second send has what is left of the one limit, not a new one
        const left = failed ? limit - (Date.now() - started) : limit;
        answer = await this.exchange(method, path, opts, cancel, left);
      } catch (err) {
        // A second send that gets no answer leaves the first one standing
        if (!failed || !(err instanceof WanderlogNetworkError)) throw err;
        answer = failed;
      }
      const { status, retryAfter, text } = answer;
      const asked = retryAfterMs(retryAfter);
      const delay = RETRY_DELAYS_MS[attempt];
      // Only a GET is ever sent twice: whether a write took effect cannot be told from here
      if (method === "GET" && (status === 429 || status === 503) && delay !== undefined) {
        const wait = asked ?? delay;
        if (wait <= MAX_RETRY_WAIT_MS) {
          await pause(wait, cancel);
          continue;
        }
      }

      if (opts.resendOnGatewayError && !failed && GATEWAY_ERRORS.has(status)) {
        const wait = asked ?? GATEWAY_RETRY_MS;
        if (wait <= MAX_RETRY_WAIT_MS && wait < limit - (Date.now() - started)) {
          failed = answer;
          await pause(wait, cancel);
          continue;
        }
      }

      if (status === 401) {
        throw new WanderlogAuthError();
      }
      // One thing may be forbidden to a valid login, so a 403 is read like any refusal: the
      // sign-in is checked before the cookie is blamed. On that check itself it means signed out
      if (status === 403) return { success: false } as Envelope<T>;
      if (status === 404) {
        throw opts.missing?.() ?? new WanderlogNotFoundError("Resource", named);
      }
      if (status === 429) throw rateLimited(method, named, asked, write);
      if (status >= 500) {
        throw new WanderlogError(
          `Wanderlog server error ${String(status)} on ${named}`,
          "upstream_error",
          write
            ? checkBeforeRepeating(method)
            : "This is a Wanderlog server issue; try again in a moment.",
        );
      }
      if (text === undefined) {
        throw new WanderlogError(
          `Unexpected response ${String(status)} on ${named}`,
          "unexpected_status",
        );
      }

      let reply: unknown;
      try {
        reply = JSON.parse(text);
      } catch {
        // JSON.parse quotes the body, which might echo our headers, so its error is dropped
      }
      if (typeof reply !== "object" || reply === null) {
        throw new WanderlogError(
          `Failed to parse JSON from ${named}`,
          "parse_error",
          write ? checkBeforeRepeating(method) : undefined,
        );
      }
      return reply as Envelope<T>;
    }
  }

  /** One request and its reply, within the time limit. */
  private async exchange(
    method: string,
    path: string,
    opts: RequestOptions,
    cancel: AbortSignal | undefined,
    limit: number,
  ): Promise<Reply> {
    const write = method !== "GET" && opts.readOnly !== true;
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
    }, limit);
    // Stopping a write that has been sent would not undo it, only hide what it did
    const stop = write ? undefined : cancel;
    try {
      const response = await fetch(`${this.config.baseUrl}${path}`, {
        method,
        headers: this.headers(
          opts.body !== undefined ? { "Content-Type": "application/json" } : {},
        ),
        // Undefined, so no body, when there is none to send
        body: JSON.stringify(opts.body),
        signal: stop ? AbortSignal.any([deadline.signal, stop]) : deadline.signal,
      });
      // An unread body holds its connection. Not awaited: it must neither hang nor hide the status
      if (!response.ok) response.body?.cancel().catch(() => undefined);
      return {
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
        text: response.ok ? await response.text() : undefined,
      };
    } catch (err) {
      const named = endpoint(method, path);
      if (stop?.aborted) {
        throw new WanderlogError(`Request to ${named} was cancelled`, "cancelled");
      }
      const problem = deadline.signal.aborted
        ? `timed out after ${String(limit / 1000)} s`
        : `failed${codeSuffix(err)}`;
      const Failure = deadline.signal.aborted ? WanderlogSlowError : WanderlogNetworkError;
      throw new Failure(
        `Request to ${named} ${problem}`,
        write ? checkBeforeRepeating(method) : undefined,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async getUser(): Promise<User> {
    // Not `request`: here a refusal is the answer, and the check after one comes through here
    try {
      const env = await this.send<{ user?: User | null }>("GET", "/api/user", { shared: true });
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
      // The trip cache shares one load between calls
      { missing: () => new WanderlogNotFoundError("Trip", tripKey), shared: true },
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
    return (
      env.data?.filter(
        (p): p is PlaceSuggestion => typeof p?.place_id === "string" && p.place_id.length > 0,
      ) ?? []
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
        { body: { place }, readOnly: true },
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

  /**
   * The website's "search this area" by text, which finds kinds of places where autocomplete only
   * completes names.
   */
  async searchPlacesByText(request: {
    query: string;
    latitude: number;
    longitude: number;
    radiusMeters: number;
  }): Promise<TextSearchPlace[]> {
    const env = await this.request<{ data?: (Partial<TextSearchPlace> | null)[] }>(
      "GET",
      `/api/placesAPI/searchPlaces?request=${encodeURIComponent(JSON.stringify(request))}`,
    );
    return (
      env.data?.filter((p): p is TextSearchPlace =>
        [p?.placeId, p?.name].every((part) => typeof part === "string" && part.length > 0),
      ) ?? []
    );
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
      // search_guides shares one load between calls
      { shared: true },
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
    stateName?: string | null;
    countryName?: string | null;
    bounds?: [number, number, number, number];
  }> {
    const env = await this.request<{
      data?: {
        id: number;
        name: string;
        stateName?: string | null;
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
    sortBy: "ratings" | "lowestToHighest";
    filters?: {
      priceRange?: { minPrice: number; maxPrice: number } | null;
      hotelClasses?: number[] | null;
      minGuestRating?: number | null;
      propertyTypes?: {
        lodgingTypes?: string[] | null;
        accommodationTypes?: string[] | null;
      };
      hotelOrVacationRental?: "hotel" | "vacationRental" | "both";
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
      { body, readOnly: true, resendOnGatewayError: true, timeLimitMs: SEARCH_TIME_LIMIT_MS },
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

  async setCurrencyPreference(currency: string, timeLimitMs = TIME_LIMIT_MS): Promise<void> {
    await this.request("POST", "/api/sessionStore", {
      body: { key: "currencyPreference", value: currency },
      timeLimitMs,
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
