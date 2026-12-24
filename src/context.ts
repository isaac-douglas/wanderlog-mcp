import { TripCache } from "./cache/trip-cache.js";
import { loadConfig, type Config } from "./config.js";
import { RestClient } from "./transport/rest.js";
import { ShareDBPool } from "./transport/sharedb.js";

export interface AppContext {
  config: Config;
  rest: RestClient;
  pool: ShareDBPool;
  tripCache: TripCache;
  /** Populated by the startup auth probe. Used by mutation tools for `addedBy`. */
  userId?: number;
  /** True when the auth probe succeeded. Tools should check this before making requests. */
  authenticated: boolean;
  /** Why the configuration is unusable, so that no tool can run. Never quotes the cookie. */
  setupProblem?: string | undefined;
}

export function createContext(config: Config = loadConfig()): AppContext {
  const rest = new RestClient(config);
  const pool = new ShareDBPool(config);
  const tripCache = new TripCache(rest, pool);
  return { config, rest, pool, tripCache, authenticated: false };
}

/** For a server that must answer although its configuration is unusable. It makes no request. */
export function createUnconfiguredContext(setupProblem: string): AppContext {
  const blank = { cookieHeader: "", baseUrl: "", wsBaseUrl: "", userAgent: "" };
  return { ...createContext(blank), setupProblem };
}
