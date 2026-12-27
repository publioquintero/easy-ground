import { describe, expect, it } from 'vitest';
import type { GeoResult } from './api';
import { settleGeo } from './geoTrust';

const M = 1 / 111_195; // degrees of latitude per meter
const geo = (over: Partial<GeoResult>, entryM = 20): GeoResult => ({
  id: '1', status: 'ok', lat: 40, lng: -112, accuracy: 'rooftop', formatted: '12 MAIN ST', city: null, state: null, zip: null,
  street_side: null, entry_lat: 40 + entryM * M, entry_lng: -112, provider: 'google', cached: false, ...over,
});

describe('settleGeo', () => {
  it('sends estimated points to review and keeps exact ones', () => {
    expect(settleGeo(geo({ accuracy: 'interpolated' })).status).toBe('review');
    expect(settleGeo(geo({})).status).toBe('ok');
    expect(settleGeo(geo({ accuracy: 'approximate' })).status).toBe('ok'); // exact building, its center
    expect(settleGeo(geo({ accuracy: 'interpolated', provider: 'census' })).status).toBe('ok');
  });
  it('drops a far road entry only around an uncertain point', () => {
    expect(settleGeo(geo({ accuracy: 'interpolated' }, 300)).entry_lat).toBeNull();
    expect(settleGeo(geo({ accuracy: 'interpolated' }, 100)).entry_lat).not.toBeNull();
    expect(settleGeo(geo({ status: 'review', accuracy: 'approximate' }, 300)).entry_lat).toBeNull();
    expect(settleGeo(geo({}, 300)).entry_lat).not.toBeNull(); // a real long driveway
  });
});
