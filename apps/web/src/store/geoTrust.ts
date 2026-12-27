import { distanceMeters } from '@easy-ground/core';
import type { GeoResult } from './api';

/** A road entry farther than this from a point that is itself uncertain can't be trusted. */
export const MAX_UNCERTAIN_ENTRY_M = 150;

/**
 * Don't take a guess for a found house. When Google has no point for a house it estimates one
 * from the street's numbering and there may be nothing there: such a result needs review.
 * Around an uncertain point, a road entry far away is dropped, since one of the two is wrong.
 * (Census estimates every point, so flagging them would say nothing.)
 */
export function settleGeo(g: GeoResult): GeoResult {
  if (g.provider !== 'google') return g;
  const status = g.status === 'ok' && g.accuracy === 'interpolated' ? 'review' : g.status;
  const farEntry =
    status === 'review' &&
    g.accuracy !== 'rooftop' &&
    g.lat != null &&
    g.lng != null &&
    g.entry_lat != null &&
    g.entry_lng != null &&
    distanceMeters({ latitude: g.lat, longitude: g.lng }, { latitude: g.entry_lat, longitude: g.entry_lng }) > MAX_UNCERTAIN_ENTRY_M;
  return { ...g, status, ...(farEntry && { entry_lat: null, entry_lng: null }) };
}
