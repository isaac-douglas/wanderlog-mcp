import { applyOp, type Json0Op } from "../ot/apply.js";
import { WanderlogError } from "../errors.js";
import type { RestClient } from "../transport/rest.js";
import type { ShareDBClient, ShareDBPool } from "../transport/sharedb.js";
import type { Geo, TripPlan } from "../types.js";

const COLD_READ_TIMEOUT_MS = 5_000;
/** A trip nothing has asked for in this long is let go: its socket, and our copy of it. */
const IDLE_TRIP_MS = 10 * 60_000;
const TIMED_OUT = Symbol("timed out");
/** Waits before asking again for a snapshot that came back older than one we know of. */
const OLD_COPY_RETRY_DELAYS_MS = [250, 750];
/** A handshake or a subscribe left unanswered: nothing but the request to read has gone out. */
const UNANSWERED_CODES = new Set(["ws_timeout", "subscribe_timeout"]);

export interface CacheEntry {
  snapshot: TripPlan;
  version: number;
  geos: Geo[];
  client: ShareDBClient;
  /** `snapshot` no longer follows the server; whoever still holds the entry must `refresh` it. */
  outOfDate?: boolean;
  /** The trip as it was just before the last write landed, where others wrote in between. */
  justBefore?: TripPlan | undefined;
  /** The last write was checked against a snapshot that had other people's changes in it. */
  othersChanged?: boolean;
  /** A write is working from this entry, so a gap must not take its client away. */
  writing?: boolean;
  /** Lets the trip go once it has been unused too long. */
  idleTimer?: NodeJS.Timeout;
  remoteOpListener: (ops: Json0Op[], version: number) => void;
  closedListener: (code: number) => void;
}

const isLive = ({ client, writing }: CacheEntry) =>
  client.isSubscribed && (writing === true || !client.needsRefetch);

/**
 * Live trip cache. On first access, validates the trip exists via REST
 * (fast 404 path for bad keys), then subscribes via ShareDBPool for live
 * updates. Incoming remote ops are applied to the cached doc so reads stay
 * current without refetching.
 *
 * Callers can read `entry.snapshot` and `entry.version` to prepare submit
 * ops with the correct version vector.
 */
export class TripCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly subscribing = new Map<string, Promise<CacheEntry>>();

  /** The newest version of each trip we have heard of; outlives the entry. */
  private readonly versions = new Map<string, number>();

  constructor(
    private readonly rest: RestClient,
    private readonly pool: ShareDBPool,
  ) {}

  async get(tripKey: string): Promise<TripPlan> {
    const entry = await this.ensureEntry(tripKey);
    return entry.snapshot;
  }

  /**
   * Read-only access that cannot hang on a slow cold subscribe. A warm entry is
   * served from the cache, which `submitOp` keeps current, so reads see our own
   * writes. A cold trip waits up to `timeoutMs` for the subscribe, then falls
   * back to a REST read while the subscribe keeps running to warm the cache.
   */
  async read(tripKey: string, timeoutMs = COLD_READ_TIMEOUT_MS): Promise<TripPlan> {
    const warm = this.entries.get(tripKey);
    if (warm && isLive(warm)) {
      this.keep(tripKey, warm);
      return warm.snapshot;
    }

    const subscribe = this.ensureEntry(tripKey);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        resolve(TIMED_OUT);
      }, timeoutMs);
    });
    try {
      const winner = await Promise.race([subscribe, timedOut]);
      if (winner !== TIMED_OUT) return winner.snapshot;
    } finally {
      clearTimeout(timer);
    }

    // Auth and not-found errors would have rejected `subscribe` before the
    // timeout, so a late rejection here is a transport problem worth a log line.
    subscribe.catch((err: unknown) => {
      // The message can name the trip key, and logs can be public
      const code = err instanceof WanderlogError ? err.code : "unknown";
      console.error(`[wanderdog] background subscribe for a trip failed (${code})`);
    });
    return this.rest.getTrip(tripKey);
  }

  async getEntry(tripKey: string): Promise<CacheEntry> {
    return this.ensureEntry(tripKey);
  }

  private async ensureEntry(tripKey: string, knownGeos?: Geo[]): Promise<CacheEntry> {
    const existing = this.entries.get(tripKey);
    if (existing) {
      if (isLive(existing)) {
        this.keep(tripKey, existing);
        return existing;
      }
      this.deleteEntry(tripKey);
    }

    const pending = this.subscribing.get(tripKey);
    if (pending) return pending;

    const promise = this.subscribeAndCache(tripKey, knownGeos);
    this.subscribing.set(tripKey, promise);
    try {
      return await promise;
    } finally {
      this.subscribing.delete(tripKey);
    }
  }

  /** Puts off letting the trip go. A write under way holds it, however long it takes. */
  private keep(tripKey: string, entry: CacheEntry): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.writing) this.keep(tripKey, entry);
      else this.deleteEntry(tripKey);
    }, IDLE_TRIP_MS);
    entry.idleTimer.unref();
  }

  /** Records that `version` of the trip has existed, so that nothing older is current. */
  private sawVersion(tripKey: string, version: number): void {
    this.versions.set(tripKey, Math.max(version, this.versions.get(tripKey) ?? 0));
  }

  /** Subscribes, going to a new connection up to `retries` times where one does not answer. */
  private async subscribe(tripKey: string, retries: number) {
    for (let retried = 0; ; retried++) {
      const client = this.pool.get(tripKey);
      try {
        return { client, snapshot: await client.subscribe(), retried };
      } catch (err) {
        this.pool.evict(tripKey, client);
        const unanswered = err instanceof WanderlogError && UNANSWERED_CODES.has(err.code);
        if (!unanswered || retried >= retries) throw err;
      }
    }
  }

  /**
   * A subscribed client and its snapshot. Wanderlog can serve a copy older than what it has
   * already acknowledged, so such a one is asked for again, a bounded number of times. The
   * last is used even so, and said so: edits sent for it are transformed, and it beats nothing.
   */
  private async subscribeCurrent(tripKey: string, retries: number) {
    for (let attempt = 0; ; attempt++) {
      const { client, snapshot, retried } = await this.subscribe(tripKey, retries);
      retries -= retried;
      if (client.version >= (this.versions.get(tripKey) ?? 0)) return { client, snapshot };
      const delay = OLD_COPY_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        console.error("[wanderdog] Wanderlog is still serving an old copy of a trip; using it.");
        return { client, snapshot };
      }
      this.pool.evict(tripKey, client);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  private async subscribeAndCache(tripKey: string, knownGeos?: Geo[]): Promise<CacheEntry> {
    // REST pre-check: fails fast with 404 → WanderlogNotFoundError.
    // Without this, a bogus trip key hangs on the WS subscribe timeout.
    // The response also gives us the trip's associated geos, which the
    // WebSocket snapshot doesn't include — we store them for search biasing.
    const geos = knownGeos ?? (await this.rest.getTripWithResources(tripKey)).geos;

    // Only a refresh knows the geos, and its caller tries it twice itself
    const { client, snapshot } = await this.subscribeCurrent(tripKey, knownGeos ? 0 : 1);
    try {
      const remoteOpListener = (ops: Json0Op[], version: number) => {
        const current = this.entries.get(tripKey);
        if (current?.client !== client) return;
        try {
          current.snapshot = applyOp(current.snapshot, ops);
          current.version = version;
        } catch {
          this.deleteEntry(tripKey);
        }
      };
      const closedListener = () => {
        if (this.entries.get(tripKey)?.client === client) {
          // Retiring the client suppresses background resubscription, which
          // could otherwise refresh the client without refreshing this cache.
          this.deleteEntry(tripKey);
        }
      };

      client.on("remoteOp", remoteOpListener);
      client.on("closed", closedListener);

      if (!client.isSubscribed) {
        client.off("remoteOp", remoteOpListener);
        client.off("closed", closedListener);
        throw new WanderlogError(
          `Trip ${tripKey} subscription closed before it could be cached`,
          "ws_closed",
        );
      }

      const entry: CacheEntry = {
        snapshot,
        version: client.version,
        geos,
        client,
        remoteOpListener,
        closedListener,
      };
      this.entries.set(tripKey, entry);
      this.keep(tripKey, entry);
      return entry;
    } catch (err) {
      this.pool.evict(tripKey, client);
      throw err;
    }
  }

  /**
   * Called after submitting an op ourselves. Applies the op as sent and bumps the version,
   * which matches the server only if nothing else was committed around it. Otherwise the
   * entry is marked `outOfDate` and left as it was.
   */
  applyLocalOp(tripKey: string, ops: Json0Op[], newVersion: number): void {
    const entry = this.entries.get(tripKey);
    if (!entry) return;
    // A cached version already this new means another edit arrived right behind our ack
    if (entry.client.needsRefetch || entry.version >= newVersion) {
      entry.outOfDate = true;
      return;
    }
    entry.snapshot = applyOp(entry.snapshot, ops);
    entry.version = newVersion;
  }

  /**
   * Replaces what `entry` holds with a new snapshot, for a caller still working from it.
   * The geos are kept, to spare a REST read (which also counts as a view of the trip).
   */
  async refresh(tripKey: string, entry: CacheEntry): Promise<void> {
    this.invalidate(tripKey);
    const fresh = await this.ensureEntry(tripKey, entry.geos);
    this.entries.set(tripKey, Object.assign(entry, fresh, { outOfDate: false }));
    // The wait that came with `fresh` would not see that `entry` is being written
    this.keep(tripKey, entry);
  }

  private deleteEntry(tripKey: string): void {
    const entry = this.entries.get(tripKey);
    if (!entry) return;
    entry.outOfDate = true;
    clearTimeout(entry.idleTimer);
    // Loaded snapshots and ops that revealed a gap count too, not only what we have applied
    this.sawVersion(tripKey, entry.client.latestVersion);
    entry.client.off("remoteOp", entry.remoteOpListener);
    entry.client.off("closed", entry.closedListener);
    this.entries.delete(tripKey);
    this.pool.evict(tripKey, entry.client);
  }

  invalidate(tripKey: string): void {
    this.deleteEntry(tripKey);
  }

  clear(): void {
    for (const tripKey of this.entries.keys()) {
      this.deleteEntry(tripKey);
    }
  }
}
