import { DEFAULT_DRIVEWAY_THRESHOLD_M, detectPrivateDriveway, isPriorityStop, type StopDraft } from '@easy-ground/core';
import type { GeoResult } from '../../store/api';
import type { StopKindFilter } from '../../store/routeSlice';

/** Every stop is exactly one kind: a pickup, a business delivery, or a home delivery. */
export function isStopKind(stop: Pick<StopDraft, 'stopType' | 'business'>, kind: StopKindFilter): boolean {
  if (stop.stopType === 'pickup') return kind === 'pickup';
  return kind === (isPriorityStop(stop) ? 'business' : 'residential');
}

export type MarkerState = 'current' | 'pending' | 'check' | 'done' | 'attempted';

export interface StopMarker {
  stopNumber: number;
  lat: number;
  lng: number;
  state: MarkerState;
  stop: StopDraft;
  geo: GeoResult;
  /** Where the truck stops, on the road (Google navigation point); null when unknown. */
  entry: { lat: number; lng: number } | null;
  /** House-to-road distance and whether it counts as a private driveway (null without an entry). */
  driveway: { isPrivate: boolean; distanceM: number } | null;
}

/** Where to drive to: the road entry when known, else the house. */
export const drivePoint = (m: StopMarker) => m.entry ?? { lat: m.lat, lng: m.lng };

export interface MapModel {
  markers: StopMarker[];
  /** Pending stops in driving order, current first — drawn as the route line. */
  path: [number, number][];
  current: StopMarker | null;
  /** Pending stops that can't be drawn yet (not located / not found). */
  unlocated: number;
  /** Pending stops on the map, in driving order (drives Prev/Next). */
  sequence: StopMarker[];
  /** Located pending stops missing from the optimized order (added after optimizing). */
  outsideOrder: number;
}

/**
 * Turn the route into what the map draws. Pending stops follow `order` (the optimized
 * sequence) when given, else GroundCloud's "#"; stops missing from `order` go last.
 */
export function buildMapModel(
  drafts: StopDraft[],
  geo: Record<number, GeoResult>,
  currentStopNumber: number | null,
  order?: number[] | null,
  drivewayThresholdM = DEFAULT_DRIVEWAY_THRESHOLD_M,
): MapModel {
  const located = drafts.filter((d) => {
    const g = geo[d.stopNumber];
    return g && g.lat !== null && g.lng !== null && (g.status === 'ok' || g.status === 'review');
  });
  const rank = new Map((order ?? []).map((n, i) => [n, i]));
  const pending = located
    .filter((d) => !d.completed)
    .sort((a, b) => (rank.get(a.stopNumber) ?? Infinity) - (rank.get(b.stopNumber) ?? Infinity) || a.stopNumber - b.stopNumber);
  const current =
    pending.find((d) => d.stopNumber === currentStopNumber) ?? pending[0] ?? null;

  const markers: StopMarker[] = located.map((stop) => {
    const g = geo[stop.stopNumber];
    const state: MarkerState = stop.completed
      ? stop.attempt
        ? 'attempted'
        : 'done'
      : stop.stopNumber === current?.stopNumber
        ? 'current'
        : g.status === 'review'
          ? 'check'
          : 'pending';
    const entry = g.entry_lat != null && g.entry_lng != null ? { lat: g.entry_lat, lng: g.entry_lng } : null;
    const check = entry
      ? detectPrivateDriveway({ latitude: g.lat!, longitude: g.lng! }, { latitude: entry.lat, longitude: entry.lng }, drivewayThresholdM)
      : null;
    const driveway = check && { isPrivate: check.isPrivateDriveway, distanceM: check.drivewayDistanceM };
    return { stopNumber: stop.stopNumber, lat: g.lat!, lng: g.lng!, state, stop, geo: g, entry, driveway };
  });

  const ordered = current ? pending.slice(pending.indexOf(current)) : [];
  const byNumber = new Map(markers.map((m) => [m.stopNumber, m]));
  return {
    markers,
    // The truck drives to each stop's road entry, so the line goes there.
    path: ordered.map((d) => {
      const p = drivePoint(byNumber.get(d.stopNumber)!);
      return [p.lat, p.lng];
    }),
    current: markers.find((m) => m.state === 'current') ?? null,
    unlocated: drafts.filter((d) => !d.completed && d.addressRaw).length - pending.length,
    sequence: pending.map((d) => byNumber.get(d.stopNumber)!),
    outsideOrder: order ? pending.filter((d) => !rank.has(d.stopNumber)).length : 0,
  };
}

/** Deep links that open turn-by-turn navigation to a stop in the phone's maps app. */
export function navigationLinks(lat: number, lng: number) {
  const dest = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  return {
    apple: `https://maps.apple.com/?daddr=${dest}&dirflg=d`,
    google: `https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=driving`,
  };
}

/** Google Maps takes a destination plus up to 9 waypoints in one link (on the phone app). */
export const GOOGLE_MAPS_MAX_STOPS = 10;

/**
 * One Google Maps directions link that drives through `points` in this order, from wherever
 * the phone is. Only the first `GOOGLE_MAPS_MAX_STOPS` fit; null with no points.
 */
export function multiStopGoogleLink(points: { lat: number; lng: number }[]): string | null {
  const stops = points.slice(0, GOOGLE_MAPS_MAX_STOPS).map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`);
  if (stops.length === 0) return null;
  const destination = stops.pop()!;
  const waypoints = stops.length > 0 ? `&waypoints=${encodeURIComponent(stops.join('|'))}` : '';
  return `https://www.google.com/maps/dir/?api=1&destination=${destination}${waypoints}&travelmode=driving`;
}

/** Leading house number of a street address ("8952 N CEDAR PASS RD" → "8952"), or null. */
export function houseNumberOf(address: string): string | null {
  const m = /^\s*(\d+[A-Z]?)\b/i.exec(address);
  return m ? m[1] : null;
}

const streetKey = (address: string) => address.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

/**
 * Other pending stops at the very same street address (apartments, suites, an office park
 * entry): the driver can deliver them in one go. Only addresses with a house number count.
 */
export function sameAddressStops(stop: StopDraft, all: StopDraft[]): StopDraft[] {
  if (!houseNumberOf(stop.addressRaw)) return [];
  const key = streetKey(stop.addressRaw);
  return all.filter((d) => d.stopNumber !== stop.stopNumber && !d.completed && streetKey(d.addressRaw) === key);
}

/** What to tell the driver when the map point may not be the house; null when it's trusted. */
export function locationWarning(m: Pick<StopMarker, 'geo' | 'stop'>): { title: string; detail: string } | null {
  if (m.geo.status !== 'review') return null;
  const house = houseNumberOf(m.stop.addressRaw);
  const detail = house ? `Look for house ${house}` : 'Check the address';
  if (m.geo.accuracy === 'interpolated') return { title: 'Estimated location', detail };
  if (house && m.geo.formatted && houseNumberOf(m.geo.formatted) !== house) return { title: 'House not found on the map', detail };
  return { title: 'Location not certain', detail };
}
