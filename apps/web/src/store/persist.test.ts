import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRoute } from './persist';
import { defaultSettings } from './routeSlice';

const load = (settings: object) => {
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ drafts: [], settings }) });
  return loadRoute()!.settings;
};
afterEach(() => vi.unstubAllGlobals());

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
