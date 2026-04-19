import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { IvFindClient, IvFindError, normalizeState } from "./ivfind-client.js";
import type { Provider, ProvidersListResponse } from "./types.js";

/**
 * MCP tool result shape.
 *
 * We always return JSON as a single text block — most MCP clients render this
 * cleanly and the receiving LLM can parse it. `isError: true` signals a
 * structured failure without throwing out of the tool handler (MCP expects
 * errors as tool results, not exceptions).
 *
 * Index signature keeps the SDK's `CallToolResult` happy.
 */
interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function ok(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function errResult(message: string, details?: Record<string, unknown>): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: message, ...(details ?? {}) }, null, 2),
      },
    ],
    isError: true,
  };
}

function handleThrown(err: unknown, hasApiKey: boolean): ToolResult {
  if (err instanceof IvFindError) {
    const details: Record<string, unknown> = {};
    if (err.status !== null) details.status = err.status;
    if (err.body !== null && err.body !== undefined) details.body = err.body;
    if (!hasApiKey && (err.status === 401 || err.status === 403 || err.status === 429)) {
      details.hint =
        "ivfind API requests appear to be rejected or rate-limited. Set the IVFIND_API_KEY environment variable to raise limits. Get a key at https://ivfind.com/api.";
    }
    return errResult(err.message, details);
  }
  return errResult(err instanceof Error ? err.message : String(err));
}

/**
 * Trim a provider record to the fields an LLM is most likely to use, to keep
 * search results compact. `get_provider` returns the full untruncated object.
 */
function compactProvider(p: Provider): Record<string, unknown> {
  return {
    name: p.name,
    slug: p.slug,
    city: p.city,
    state: p.state,
    zip: p.zip,
    phone: p.phone,
    website: p.website,
    rating: p.rating,
    review_count: p.review_count,
    is_mobile: p.is_mobile,
    service_radius_miles: p.service_radius_miles,
    services: Array.isArray(p.services)
      ? p.services.slice(0, 12).map(s => s.name).filter(Boolean)
      : undefined,
    accepts_hsa_fsa: p.accepts_hsa_fsa,
    offers_same_day: p.offers_same_day,
    claimed: p.claimed,
    verified: p.verified,
    profile_url: p.profile_url,
  };
}

// ---------------------------------------------------------------------------
// search_providers
// ---------------------------------------------------------------------------

export const searchProvidersShape = {
  city: z.string().min(1).optional().describe("Partial match on city name."),
  zip: z
    .string()
    .regex(/^\d{5}$/u, "zip must be a 5-digit US postal code")
    .optional()
    .describe("5-digit US zip code. Geocoded to lat/lng unless lat/lng are also supplied."),
  state: z
    .string()
    .min(2)
    .optional()
    .describe("Two-letter US state code (e.g. 'CA') or full state name (e.g. 'California')."),
  lat: z.number().min(-90).max(90).optional().describe("Explicit latitude. Takes precedence over zip and city."),
  lng: z.number().min(-180).max(180).optional().describe("Explicit longitude. Takes precedence over zip and city."),
  service: z
    .string()
    .min(1)
    .optional()
    .describe("Filter by IV service type (e.g. 'NAD+', 'Myers Cocktail', 'Hydration'). Partial match."),
  service_type: z
    .enum(["mobile", "clinic", "all"])
    .default("all")
    .describe(
      "Filter by provider format: 'mobile' (comes to you), 'clinic' (brick-and-mortar), or 'all'. Default 'all'.",
    ),
  radius_miles: z
    .number()
    .positive()
    .max(500)
    .default(25)
    .describe("Search radius in miles, applied when lat/lng are available. Default 25."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum providers to return. Default 20, max 100."),
};

const searchProvidersSchema = z.object(searchProvidersShape);
type SearchProvidersInput = z.infer<typeof searchProvidersSchema>;

async function searchProvidersHandler(
  client: IvFindClient,
  rawInput: unknown,
): Promise<ToolResult> {
  let input: SearchProvidersInput;
  try {
    input = searchProvidersSchema.parse(rawInput ?? {});
  } catch (err) {
    return errResult("Invalid input", { validation: err instanceof Error ? err.message : String(err) });
  }

  try {
    let lat = input.lat;
    let lng = input.lng;

    // Geocode zip if coords not supplied.
    if ((lat === undefined || lng === undefined) && input.zip) {
      try {
        const geo = await client.geocodeZip(input.zip);
        lat = geo.lat;
        lng = geo.lng;
      } catch (geoErr) {
        return handleThrown(geoErr, client.hasApiKey());
      }
    }

    // Map service_type → mobile param.
    let mobileParam: boolean | undefined;
    if (input.service_type === "mobile") mobileParam = true;
    else if (input.service_type === "clinic") mobileParam = false;
    else mobileParam = false; // "all" — pass mobile=false so upstream returns both mobile and clinic

    const state = input.state ? normalizeState(input.state) : undefined;

    const response: ProvidersListResponse = await client.searchProviders({
      lat,
      lng,
      radius: input.radius_miles,
      state,
      city: input.city,
      service: input.service,
      mobile: mobileParam,
      page: 1,
      per_page: input.limit,
    });

    // "clinic" isn't a native upstream filter — post-filter out mobile results.
    let data = response.data;
    if (input.service_type === "clinic") {
      data = data.filter(p => p.is_mobile === false);
    }

    const compact = data.map(compactProvider);

    return ok({
      data: compact,
      meta: {
        total: response.meta?.total ?? data.length,
        returned: compact.length,
        page: response.meta?.page ?? 1,
        per_page: response.meta?.per_page ?? input.limit,
        filters: {
          city: input.city,
          zip: input.zip,
          state,
          lat,
          lng,
          service: input.service,
          service_type: input.service_type,
          radius_miles: input.radius_miles,
        },
      },
    });
  } catch (err) {
    return handleThrown(err, client.hasApiKey());
  }
}

// ---------------------------------------------------------------------------
// get_provider
// ---------------------------------------------------------------------------

export const getProviderShape = {
  slug: z
    .string()
    .min(1)
    .regex(/^[a-z0-9-]+$/i, "slug must be url-safe (letters, digits, hyphens)")
    .describe("The provider's URL slug, e.g. 'acme-iv-therapy-los-angeles'."),
};

const getProviderSchema = z.object(getProviderShape);

async function getProviderHandler(client: IvFindClient, rawInput: unknown): Promise<ToolResult> {
  let input: z.infer<typeof getProviderSchema>;
  try {
    input = getProviderSchema.parse(rawInput ?? {});
  } catch (err) {
    return errResult("Invalid input", { validation: err instanceof Error ? err.message : String(err) });
  }

  try {
    const response = await client.getProvider(input.slug);
    return ok(response);
  } catch (err) {
    return handleThrown(err, client.hasApiKey());
  }
}

// ---------------------------------------------------------------------------
// list_services — derived: aggregate service names across search results
// ---------------------------------------------------------------------------

async function listServicesHandler(client: IvFindClient): Promise<ToolResult> {
  try {
    // Single page of 100 providers. This is not exhaustive — a dedicated
    // /api/v1/services endpoint on ivfind would be faster and more complete.
    // Flagged as a v2 improvement in the README.
    const response = await client.searchProviders({
      per_page: 100,
      page: 1,
      mobile: false, // include both mobile and clinic
    });

    const seen = new Set<string>();
    for (const p of response.data) {
      const services = Array.isArray(p.services) ? p.services : [];
      for (const s of services) {
        const name = typeof s?.name === "string" ? s.name.trim() : "";
        if (name) seen.add(name);
      }
    }

    const sorted = Array.from(seen).sort((a, b) => a.localeCompare(b));
    return ok({
      data: sorted,
      meta: {
        count: sorted.length,
        sampled_from_providers: response.data.length,
        note: "Derived from a sample of providers. A dedicated services endpoint may be added in v2.",
      },
    });
  } catch (err) {
    return handleThrown(err, client.hasApiKey());
  }
}

// ---------------------------------------------------------------------------
// list_cities — cities in a given state with provider counts
// ---------------------------------------------------------------------------

export const listCitiesShape = {
  state: z
    .string()
    .min(2)
    .describe("Two-letter US state code (e.g. 'CA') or full state name (e.g. 'California')."),
};

const listCitiesSchema = z.object(listCitiesShape);

async function listCitiesHandler(client: IvFindClient, rawInput: unknown): Promise<ToolResult> {
  let input: z.infer<typeof listCitiesSchema>;
  try {
    input = listCitiesSchema.parse(rawInput ?? {});
  } catch (err) {
    return errResult("Invalid input", { validation: err instanceof Error ? err.message : String(err) });
  }

  const state = normalizeState(input.state);

  try {
    const counts = new Map<string, number>();
    // Walk up to 5 pages of 100 for reasonably complete coverage without
    // hammering the API. Most states fit comfortably in this window.
    for (let page = 1; page <= 5; page++) {
      const response = await client.searchProviders({
        state,
        per_page: 100,
        page,
        mobile: false,
      });

      for (const p of response.data) {
        if (!p.city) continue;
        const key = p.city.trim();
        if (!key) continue;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }

      const totalPages = response.meta?.total_pages ?? 1;
      if (page >= totalPages) break;
      if (response.data.length === 0) break;
    }

    const sorted = Array.from(counts.entries())
      .map(([city, count]) => ({ city, count }))
      .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city));

    return ok({
      data: sorted,
      meta: {
        state,
        city_count: sorted.length,
      },
    });
  } catch (err) {
    return handleThrown(err, client.hasApiKey());
  }
}

// ---------------------------------------------------------------------------
// list_states — all US states with at least one provider
// ---------------------------------------------------------------------------

async function listStatesHandler(client: IvFindClient): Promise<ToolResult> {
  try {
    const counts = new Map<string, number>();
    // Aggregate across up to 10 pages (1000 providers) — enough to cover every
    // state with at least one listing in practice. Cached by the client.
    for (let page = 1; page <= 10; page++) {
      const response = await client.searchProviders({
        per_page: 100,
        page,
        mobile: false,
      });

      for (const p of response.data) {
        if (!p.state) continue;
        const key = String(p.state).trim().toUpperCase();
        if (!key) continue;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }

      const totalPages = response.meta?.total_pages ?? 1;
      if (page >= totalPages) break;
      if (response.data.length === 0) break;
    }

    const sorted = Array.from(counts.entries())
      .map(([state, count]) => ({ state, count }))
      .sort((a, b) => b.count - a.count || a.state.localeCompare(b.state));

    return ok({
      data: sorted,
      meta: {
        state_count: sorted.length,
        note: "Counts are derived from a sample of up to 1000 providers. A dedicated aggregate endpoint may be added in v2.",
      },
    });
  } catch (err) {
    return handleThrown(err, client.hasApiKey());
  }
}

// ---------------------------------------------------------------------------
// Registration — called once from index.ts
// ---------------------------------------------------------------------------

export function registerTools(server: McpServer, client: IvFindClient): void {
  server.registerTool(
    "search_providers",
    {
      title: "Search IV therapy providers",
      description:
        "Search ivfind.com for IV therapy providers by location (city, zip, state, or lat/lng), " +
        "service type, and radius. Read-only.",
      inputSchema: searchProvidersShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => searchProvidersHandler(client, args),
  );

  server.registerTool(
    "get_provider",
    {
      title: "Get provider details",
      description: "Fetch the full record for a single ivfind.com provider by URL slug. Read-only.",
      inputSchema: getProviderShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => getProviderHandler(client, args),
  );

  server.registerTool(
    "list_services",
    {
      title: "List IV therapy service types",
      description:
        "List unique IV therapy service names (Hydration, NAD+, Myers Cocktail, etc.) offered across " +
        "the directory. Derived from a sample of providers and cached in-memory.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => listServicesHandler(client),
  );

  server.registerTool(
    "list_cities",
    {
      title: "List cities in a state with providers",
      description:
        "List cities in a given US state that have at least one IV therapy provider, with per-city counts. Read-only.",
      inputSchema: listCitiesShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => listCitiesHandler(client, args),
  );

  server.registerTool(
    "list_states",
    {
      title: "List US states with providers",
      description:
        "List all US states that have at least one IV therapy provider in the directory, with per-state counts. Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => listStatesHandler(client),
  );
}
