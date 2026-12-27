import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRoute } from './persist';
import { defaultSettings } from './routeSlice';

const loadAll = (saved: object) => {
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ drafts: [], ...saved }) });
  return loadRoute()!;
};
const load = (settings: object) => loadAll({ settings }).settings;
afterEach(() => vi.unstubAllGlobals());

describe('loadRoute estimated locations', () => {
  const geo = { 7: { id: '7', status: 'ok', lat: 40, lng: -112, accuracy: 'interpolated', provider: 'google' } };
  it('flags them once: a location confirmed later stays confirmed', () => {
    const first = loadAll({ geo, settings: { defaultsVersion: 2 } });
    expect(first.geo[7].status).toBe('review');
    expect(loadAll({ geo, settings: first.settings }).geo[7].status).toBe('ok');
  });
});

describe('loadRoute pickup window', () => {
  const old = { from: '14:00', to: '17:00' };
  it('moves the old default to the new one, once', () => {
    const s = load({ pickupWindow: old });
    expect(s.pickupWindow).toEqual({ from: '15:30', to: '17:00' });
    expect(load({ ...s, pickupWindow: old }).pickupWindow).toEqual(old);
  });
  it('keeps a window the driver chose', () => {
    const own = { from: '13:00', to: '16:00' };
    expect(load({ pickupWindow: own }).pickupWindow).toEqual(own);
    expect(load({}).pickupWindow).toEqual(defaultSettings.pickupWindow);
  });
});
