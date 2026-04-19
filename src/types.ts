/**
 * Shared types for ivfind-mcp.
 *
 * These mirror the response shapes from ivfind.com's /api/v1 endpoints.
 * Fields are kept optional/loose on purpose — the MCP server is a stateless
 * proxy and we don't want schema drift on the upstream API to break it.
 */

export interface Service {
  name: string;
  price?: number | null;
  duration_minutes?: number | null;
  description?: string | null;
  [key: string]: unknown;
}

export interface Provider {
  id: number | string;
  name: string;
  slug: string;
  city: string | null;
  state: string | null;
  zip?: string | null;
  lat?: number | null;
  lng?: number | null;
  address?: string | null;
  phone?: string | null;
  website?: string | null;
  rating?: number | null;
  review_count?: number | null;
  is_mobile?: boolean;
  service_radius_miles?: number | null;
  credentials?: unknown[];
  services?: Service[];
  accepts_hsa_fsa?: boolean;
  offers_same_day?: boolean;
  offers_event_packages?: boolean;
  claimed?: boolean;
  verified?: boolean;
  description?: string | null;
  profile_url?: string;
  [key: string]: unknown;
}

export interface ProvidersListResponse {
  data: Provider[];
  meta: {
    total: number;
    page: number;
    per_page: number;
    total_pages: number;
    filters?: Record<string, unknown>;
  };
}

export interface ProviderResponse {
  data: Provider;
}

export interface GeocodeResponse {
  lat: number;
  lng: number;
}

export interface ApiErrorResponse {
  error: string;
  [key: string]: unknown;
}

export type ProviderSearchParams = {
  lat?: number;
  lng?: number;
  radius?: number;
  state?: string;
  city?: string;
  service?: string;
  mobile?: boolean;
  page?: number;
  per_page?: number;
};
