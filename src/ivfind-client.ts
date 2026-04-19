import type {
  GeocodeResponse,
  ProviderResponse,
  ProviderSearchParams,
  ProvidersListResponse,
} from "./types.js";

const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO",
  montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ",
  "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
  ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT",
  vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV",
  wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
};

/**
 * Normalize a state string to a 2-letter uppercase code.
 * Accepts either a 2-letter code (any case) or a full state name.
 * Returns the input uppercased if it doesn't match a known state — upstream
 * API will handle the invalid case.
 */
export function normalizeState(state: string): string {
  const trimmed = state.trim();
  if (trimmed.length === 2) return trimmed.toUpperCase();
  const key = trimmed.toLowerCase();
  return US_STATES[key] ?? trimmed.toUpperCase();
}

export class IvFindError extends Error {
  public readonly status: number | null;
  public readonly body: unknown;

  constructor(message: string, status: number | null, body: unknown) {
    super(message);
    this.name = "IvFindError";
    this.status = status;
    this.body = body;
  }
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface IvFindClientOptions {
  baseUrl?: string;
  apiKey?: string;
  userAgent?: string;
  cacheTtlMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Thin wrapper over ivfind.com /api/v1.
 *
 * - Injects X-API-Key header when `IVFIND_API_KEY` is provided.
 * - Small in-memory TTL cache keyed by URL for GET requests (default 1h).
 * - Normalizes errors into `IvFindError` with status + body for tool handlers
 *   to turn into structured MCP error responses.
 */
export class IvFindClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly userAgent: string;
  private readonly cacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, CacheEntry<unknown>>();

  constructor(opts: IvFindClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://ivfind.com/api/v1").replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.userAgent = opts.userAgent ?? "ivfind-mcp";
    this.cacheTtlMs = opts.cacheTtlMs ?? 60 * 60 * 1000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Returns true if the client has an API key configured. */
  hasApiKey(): boolean {
    return !!this.apiKey;
  }

  /** Absolute base URL (no trailing slash), e.g. `https://ivfind.com/api/v1`. */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** Derive the site origin from the base URL (strip the `/api/v1` suffix). */
  private getSiteOrigin(): string {
    // baseUrl is like https://ivfind.com/api/v1 — strip the path
    try {
      const u = new URL(this.baseUrl);
      return `${u.protocol}//${u.host}`;
    } catch {
      return "https://ivfind.com";
    }
  }

  private cacheGet<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  private cacheSet<T>(key: string, value: T, ttlMs = this.cacheTtlMs): void {
    this.cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  private buildUrl(path: string, params?: Record<string, string | number | boolean | undefined>): string {
    const url = new URL(this.baseUrl + (path.startsWith("/") ? path : `/${path}`));
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === "") continue;
        url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  private async request<T>(url: string, useCache = true): Promise<T> {
    if (useCache) {
      const cached = this.cacheGet<T>(url);
      if (cached !== undefined) return cached;
    }

    const headers: Record<string, string> = {
      "Accept": "application/json",
      "User-Agent": this.userAgent,
    };
    if (this.apiKey) headers["X-API-Key"] = this.apiKey;

    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "GET", headers });
    } catch (err) {
      throw new IvFindError(
        `Network request failed: ${err instanceof Error ? err.message : String(err)}`,
        null,
        null,
      );
    }

    const text = await res.text();
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }

    if (!res.ok) {
      const message =
        (body && typeof body === "object" && "error" in body && typeof (body as { error: unknown }).error === "string"
          ? (body as { error: string }).error
          : `HTTP ${res.status} from ivfind API`);
      throw new IvFindError(message, res.status, body);
    }

    if (useCache) this.cacheSet(url, body);
    return body as T;
  }

  /** GET /api/v1/providers with filters. */
  async searchProviders(params: ProviderSearchParams): Promise<ProvidersListResponse> {
    const query: Record<string, string | number | boolean | undefined> = {
      lat: params.lat,
      lng: params.lng,
      radius: params.radius,
      state: params.state,
      city: params.city,
      service: params.service,
      page: params.page,
      per_page: params.per_page,
    };
    // The upstream API interprets `mobile=false` as "include all" (not "clinic-only"):
    // when set to anything other than "false" the filter requires isMobile=true.
    // We pass through boolean → string here and let callers post-filter if they
    // truly want clinic-only.
    if (typeof params.mobile === "boolean") {
      query.mobile = params.mobile ? "true" : "false";
    }
    const url = this.buildUrl("/providers", query);
    return this.request<ProvidersListResponse>(url);
  }

  /** GET /api/v1/providers/{slug}. Not cached (may be stale for single lookups). */
  async getProvider(slug: string): Promise<ProviderResponse> {
    const url = this.buildUrl(`/providers/${encodeURIComponent(slug)}`);
    return this.request<ProviderResponse>(url, false);
  }

  /**
   * GET /api/geocode?zip=... — lives at the site root, not under /api/v1.
   * Used by search_providers when a zip is supplied without explicit lat/lng.
   */
  async geocodeZip(zip: string): Promise<GeocodeResponse> {
    const origin = this.getSiteOrigin();
    const url = `${origin}/api/geocode?zip=${encodeURIComponent(zip)}`;
    // Reuse the same request pipeline for consistent error handling.
    return this.request<GeocodeResponse>(url);
  }
}
