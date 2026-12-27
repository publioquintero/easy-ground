import { settleGeo } from './geoTrust';
import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react';

export interface HealthResponse {
  status: 'ok';
  services: Record<'postgres' | 'redis' | 'storage', 'up' | 'down'>;
}

/** Where the route is — GroundCloud's manifest has no city/ZIP. */
export interface RouteArea {
  zip?: string;
  city?: string;
  state?: string;
  /** Center of the route (only sent with a request): biases matches and finds nearby towns. */
  lat?: number;
  lng?: number;
}

export type GeoStatus = 'ok' | 'review' | 'not_found' | 'error';

export interface GeoResult {
  id: string;
  status: GeoStatus;
  lat: number | null;
  lng: number | null;
  accuracy: 'rooftop' | 'interpolated' | 'approximate' | null;
  formatted: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  street_side: 'L' | 'R' | null;
  /** Where the truck stops for this address (on the road). Google only. */
  entry_lat?: number | null;
  entry_lng?: number | null;
  /** From Google Address Validation: true business, false residential, null unknown. */
  business?: boolean | null;
  provider: string;
  cached: boolean;
}

export interface GeocodeRequest {
  area: RouteArea;
  /** `zip` overrides the area for that address (known from a package label). */
  addresses: { id: string; address: string; zip?: string }[];
}

export interface RoadPathResponse {
  provider: string;
  path: [number, number][];
  distance_m: number;
  duration_s: number;
  legs_distance_m: number[];
  legs_duration_s: number[];
}

export interface RoadMatrixResponse {
  provider: string;
  /** Road distance between points[i] and points[j] (i < j); null when there is no road route. */
  pairs: { i: number; j: number; distance_m: number | null; duration_s: number | null }[];
  billed_elements: number;
}

export interface NavStep {
  /** "Turn right onto N Main St"; the maneuver happens at the start of the step. */
  instruction: string;
  /** Google-style: TURN_LEFT, TURN_SLIGHT_RIGHT, UTURN_LEFT, ROUNDABOUT_RIGHT, MERGE, DEPART… */
  maneuver: string;
  distance_m: number;
  duration_s: number;
  /** Index in `path` where this step ends. */
  end_index: number;
}

export interface NavigateResponse {
  provider: string;
  path: [number, number][];
  distance_m: number;
  duration_s: number;
  steps: NavStep[];
}

export interface NavigateRequest {
  origin: { lat: number; lng: number };
  destination: { lat: number; lng: number };
  heading?: number | null;
}

export interface PlaceAddress {
  street: string;
  unit: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  lat: number | null;
  lng: number | null;
}

export interface PlaceSuggestion {
  id: string;
  main: string;
  secondary: string;
  provider: 'google' | 'photon';
  /** Known right away for OpenStreetMap results; Google's needs placeDetails. */
  address: PlaceAddress | null;
}

export const api = createApi({
  reducerPath: 'api',
  baseQuery: fetchBaseQuery({ baseUrl: '/api' }),
  endpoints: (build) => ({
    health: build.query<HealthResponse, void>({ query: () => 'health' }),
    geocode: build.mutation<{ provider: string; results: GeoResult[] }, GeocodeRequest>({
      query: (body) => ({ url: 'geocode', method: 'POST', body }),
      transformResponse: (r: { provider: string; results: GeoResult[] }) => ({ ...r, results: r.results.map(settleGeo) }),
    }),
    // A POST that only reads: a query so RTK caches it by its points.
    roadPath: build.query<RoadPathResponse, { points: { lat: number; lng: number }[] }>({
      query: (body) => ({ url: 'routes/road-path', method: 'POST', body }),
      keepUnusedDataFor: 600,
    }),
    // Road distances between nearby points for the optimizer (also a read-only POST).
    roadMatrix: build.query<RoadMatrixResponse, { points: { lat: number; lng: number }[] }>({
      query: (body) => ({ url: 'routes/matrix', method: 'POST', body }),
      keepUnusedDataFor: 600,
    }),
    navigate: build.mutation<NavigateResponse, NavigateRequest>({
      query: (body) => ({ url: 'routes/navigate', method: 'POST', body }),
    }),
    placeSuggestions: build.query<{ provider: string; suggestions: PlaceSuggestion[] }, { q: string; lat?: number; lng?: number; session?: string }>({
      query: (body) => ({ url: 'places/autocomplete', method: 'POST', body }),
      keepUnusedDataFor: 300,
    }),
    // Read-only POST, cached by its items (same businesses every day).
    businessNames: build.query<
      { available: boolean; names: { id: string; name: string | null }[] },
      { items: { id: string; address: string; lat: number; lng: number; unit?: string | null; customer?: string | null }[] }
    >({
      query: (body) => ({ url: 'places/business-names', method: 'POST', body }),
      keepUnusedDataFor: 3600,
    }),
    placeDetails: build.query<PlaceAddress, { id: string; session?: string }>({
      query: ({ id, session }) => ({ url: 'places/details', params: session ? { id, session } : { id } }),
    }),
  }),
});

export const {
  useHealthQuery,
  useGeocodeMutation,
  useRoadPathQuery,
  useLazyRoadMatrixQuery,
  useNavigateMutation,
  usePlaceSuggestionsQuery,
  useLazyPlaceDetailsQuery,
  useBusinessNamesQuery,
} = api;
