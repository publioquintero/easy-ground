import { describe, expect, it } from 'vitest';
import type { StopDraft } from '@easy-ground/core';
import type { GeoResult } from '../../store/api';
import { buildMapModel, houseNumberOf, isStopKind, locationWarning, multiStopGoogleLink, navigationLinks, sameAddressStops } from './mapModel';

const stop = (n: number, completed = false): StopDraft => ({
  stopNumber: n, stopType: 'delivery', shelfId: null, packageCount: 1, customerName: null,
  addressRaw: `${n} MAIN ST`, addressLine2: null, completed,
});
const geo = (n: number, status: GeoResult['status'] = 'ok'): GeoResult => ({
  id: String(n), status, lat: status === 'not_found' ? null : 40 + n / 100, lng: status === 'not_found' ? null : -90,
  accuracy: 'interpolated', formatted: null, city: null, state: null, zip: null, street_side: null, provider: 'census', cached: false,
});

describe('locationWarning', () => {
  const warn = (over: Partial<GeoResult>) => locationWarning({ stop: stop(12), geo: { ...geo(12, 'review'), ...over } });
  it('says why the point is uncertain and which house to look for', () => {
    expect(warn({})).toEqual({ title: 'Estimated location', detail: 'Look for house 12' });
    expect(warn({ accuracy: 'approximate', formatted: 'Main St, Town' })?.title).toBe('House not found on the map');
    expect(warn({ accuracy: 'rooftop', formatted: '12 Main St, Town' })?.title).toBe('Location not certain');
    expect(warn({ status: 'ok' })).toBeNull();
  });
});

describe('isStopKind', () => {
  it('puts every stop in exactly one kind', () => {
    const kinds = (s: StopDraft) => (['business', 'residential', 'pickup'] as const).filter((k) => isStopKind(s, k));
    expect(kinds(stop(1))).toEqual(['residential']);
    expect(kinds({ ...stop(1), business: false })).toEqual(['residential']);
    expect(kinds({ ...stop(1), business: true })).toEqual(['business']);
    expect(kinds({ ...stop(1), stopType: 'pickup', business: true })).toEqual(['pickup']);
    expect(kinds({ ...stop(1), stopType: 'pickup' })).toEqual(['pickup']);
  });
});

describe('buildMapModel', () => {
  const drafts = [stop(1, true), stop(2), stop(3), stop(4), stop(5)];
  const located = { 1: geo(1), 2: geo(2), 3: geo(3, 'review'), 4: geo(4, 'not_found'), 5: geo(5) };

  it('marks completed, current, uncertain and pending stops; skips unlocated ones', () => {
    const m = buildMapModel(drafts, located, null);
    expect(m.markers.map((x) => [x.stopNumber, x.state])).toEqual([[1, 'done'], [2, 'current'], [3, 'check'], [5, 'pending']]);
    expect(m.unlocated).toBe(1);
  });

  it('draws the line from the current stop onward', () => {
    const m = buildMapModel(drafts, located, 3);
    expect(m.current?.stopNumber).toBe(3);
    expect(m.path).toEqual([[40.03, -90], [40.05, -90]]);
  });

  it('falls back to the first pending stop when the current one is completed', () => {
    expect(buildMapModel(drafts, located, 1).current?.stopNumber).toBe(2);
  });

  it('shows a failed attempt apart from a delivery, and out of the route', () => {
    const failed = { ...stop(2, true), attempt: { reason: 'closed' as const, at: '2026-12-12T15:00:00Z' } };
    const m = buildMapModel([stop(1, true), failed, stop(5)], { 1: geo(1), 2: geo(2), 5: geo(5) }, null);
    expect(m.markers.map((x) => [x.stopNumber, x.state])).toEqual([[1, 'done'], [2, 'attempted'], [5, 'current']]);
    expect(m.sequence.map((x) => x.stopNumber)).toEqual([5]);
  });
});

describe('buildMapModel — optimized order', () => {
  const drafts = [stop(1), stop(2), stop(3), stop(4)];
  const located = { 1: geo(1), 2: geo(2), 3: geo(3), 4: geo(4) };

  it('follows the given order and puts stops added later at the end', () => {
    const m = buildMapModel(drafts, located, null, [3, 1, 2]);
    expect(m.sequence.map((x) => x.stopNumber)).toEqual([3, 1, 2, 4]);
    expect(m.current?.stopNumber).toBe(3);
    expect(m.outsideOrder).toBe(1);
    expect(m.path).toEqual([[40.03, -90], [40.01, -90], [40.02, -90], [40.04, -90]]);
  });
});

describe('navigationLinks', () => {
  it('builds Apple and Google Maps driving links', () => {
    const l = navigationLinks(45.1234567, -93.1);
    expect(l.apple).toBe('https://maps.apple.com/?daddr=45.123457,-93.100000&dirflg=d');
    expect(l.google).toContain('destination=45.123457,-93.100000&travelmode=driving');
  });
});

describe('computeOptimizedOrder', () => {
  const drafts = [stop(1), stop(2), stop(3), stop(4)];
  // Stops on a north-south line; GroundCloud order zig-zags 1(40.01) → 2(40.02) → 3(40.03) → 4(40.04).
  const located = { 1: geo(1), 2: geo(2), 3: geo(3), 4: geo(4) };

  it('starts from the driver and reorders every pending stop', async () => {
    const { computeOptimizedOrder } = await import('./useOptimize');
    const model = buildMapModel(drafts, located, 1);
    // Driver is north of stop 4: best is to go 4 → 3 → 2 → 1.
    const r = computeOptimizedOrder(model, { latitude: 40.05, longitude: -90 })!;
    expect(r.order).toEqual([4, 3, 2, 1]);
    expect(r.startedFrom).toBe('location');
    expect(r.distanceM).toBeLessThan(r.baselineM);
  });

  it('without GPS keeps the current stop first', async () => {
    const { computeOptimizedOrder } = await import('./useOptimize');
    const r = computeOptimizedOrder(buildMapModel(drafts, located, 3), null)!;
    expect(r.order[0]).toBe(3);
    expect(r.startedFrom).toBe('stop');
  });

  it('does the chosen SID groups first, in the chosen order', async () => {
    const { computeOptimizedOrder } = await import('./useOptimize');
    const sids: Record<number, string> = { 1: '2101', 2: 'FL3', 3: '1203', 4: '2140' };
    const withSid = drafts.map((d) => ({ ...d, shelfId: sids[d.stopNumber] }));
    const from = { latitude: 40.0, longitude: -90 };
    const r = computeOptimizedOrder(buildMapModel(withSid, located, null), from, false, undefined, 'off', undefined, ['FL', '2'])!;
    expect(r.order).toEqual([2, 1, 4, 3]);
    expect(r.groupOrder).toEqual(['FL', '2']);
  });
});

describe('multiStopGoogleLink', () => {
  it('puts the last point as destination and the rest as waypoints, in order', () => {
    const url = multiStopGoogleLink([{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }, { lat: 5, lng: 6 }])!;
    expect(url).toContain('destination=5.000000,6.000000');
    expect(decodeURIComponent(url)).toContain('waypoints=1.000000,2.000000|3.000000,4.000000');
  });

  it('keeps only the first 10 stops and handles one or none', () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ lat: i, lng: i }));
    const url = decodeURIComponent(multiStopGoogleLink(many)!);
    expect(url).toContain('destination=9.000000,9.000000');
    expect(url.split('|')).toHaveLength(9);
    expect(multiStopGoogleLink([{ lat: 1, lng: 1 }])).not.toContain('waypoints');
    expect(multiStopGoogleLink([])).toBeNull();
  });
});

describe('sameAddressStops', () => {
  it('finds other pending stops at the same street address', () => {
    const a = { ...stop(1), addressRaw: '120 N Main St', addressLine2: 'APT 1' };
    const b = { ...stop(2), addressRaw: '120 N MAIN ST.', addressLine2: 'APT 7' };
    const c = { ...stop(3), addressRaw: '122 N Main St' };
    const d = { ...stop(4, true), addressRaw: '120 N Main St' };
    expect(sameAddressStops(a, [a, b, c, d]).map((x) => x.stopNumber)).toEqual([2]);
    expect(sameAddressStops({ ...stop(5), addressRaw: 'PO BOX 9' }, [a, b])).toEqual([]);
    expect(houseNumberOf(' 8952 N CEDAR')).toBe('8952');
  });
});
