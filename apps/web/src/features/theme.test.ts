import { describe, expect, it } from 'vitest';
import { autoTheme, sunElevation } from './theme';

// Salt Lake City area.
const SLC = { lat: 40.76, lng: -111.89 };

describe('sunElevation', () => {
  it('is high at local noon in summer and below the horizon at midnight', () => {
    // 2026-06-21 ~13:30 MDT = 19:30 UTC (solar noon); midnight MDT = 06:00 UTC.
    expect(sunElevation(new Date(Date.UTC(2026, 5, 21, 19, 30)), SLC.lat, SLC.lng)).toBeGreaterThan(65);
    expect(sunElevation(new Date(Date.UTC(2026, 5, 22, 6, 0)), SLC.lat, SLC.lng)).toBeLessThan(-15);
  });
});

describe('autoTheme', () => {
  it('follows the sun at a known place', () => {
    expect(autoTheme(new Date(Date.UTC(2026, 11, 1, 19, 0)), SLC)).toBe('light'); // noon in winter
    expect(autoTheme(new Date(Date.UTC(2026, 11, 2, 2, 0)), SLC)).toBe('dark'); // 7 PM in winter
  });
});
