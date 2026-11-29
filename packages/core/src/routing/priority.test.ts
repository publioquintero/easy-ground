import { describe, expect, it } from 'vitest';
import { optimizeInGroups, optimizeWithPriority, shelfGroup, sortShelfGroups } from './priority';
import type { RoutePoint } from './optimize';

const flat = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) =>
  Math.hypot(a.latitude - b.latitude, a.longitude - b.longitude);
const pt = (id: number, x: number): RoutePoint => ({ id, latitude: 0, longitude: x });

describe('optimizeWithPriority', () => {
  // Homes at 1..3, businesses far out at 8 and 9; the driver starts at 0.
  const points = [pt(1, 1), pt(2, 2), pt(3, 3), pt(8, 8), pt(9, 9)];
  const start = { latitude: 0, longitude: 0 };

  it('visits priority stops first even when homes are closer', () => {
    const r = optimizeWithPriority(points, new Set([8, 9]), { start, distance: flat });
    expect(r.order).toEqual([8, 9, 3, 2, 1]);
    expect(r.priorityCount).toBe(2);
    expect(r.distance).toBeCloseTo(9 + 6 + 2);
  });

  it('is a plain optimization when nothing (or everything) is priority', () => {
    expect(optimizeWithPriority(points, new Set(), { start, distance: flat }).order).toEqual([1, 2, 3, 8, 9]);
    expect(optimizeWithPriority(points, new Set([1, 2, 3, 8, 9]), { start, distance: flat }).order).toEqual([1, 2, 3, 8, 9]);
  });
});

describe('shelfGroup', () => {
  it('groups by first character, FL anywhere wins', () => {
    expect(shelfGroup('1203')).toBe('1');
    expect(shelfGroup(' 2b4 ')).toBe('2');
    expect(shelfGroup('FL12')).toBe('FL');
    expect(shelfGroup('1FL')).toBe('FL');
    expect(shelfGroup(null)).toBeNull();
    expect(shelfGroup('')).toBeNull();
  });

  it('sorts numbers, then letters, then FL', () => {
    expect(sortShelfGroups(['FL', '2', 'A', '1', '2'])).toEqual(['1', '2', 'A', 'FL']);
  });
});

describe('optimizeInGroups', () => {
  const start = { latitude: 0, longitude: 0 };

  it('finishes each group before the next, chaining from its last stop', () => {
    // Group A far away (8, 9), group B close (1, 2): A first because the driver chose it.
    const r = optimizeInGroups([[pt(8, 8), pt(9, 9)], [pt(1, 1), pt(2, 2)]], new Set(), { start, distance: flat });
    expect(r.order).toEqual([8, 9, 2, 1]);
    expect(r.distance).toBeCloseTo(9 + 8);
  });

  it('puts priority stops first inside each group and skips empty groups', () => {
    const r = optimizeInGroups([[], [pt(1, 1), pt(5, 5)], [pt(6, 6)]], new Set([5]), { start, distance: flat });
    expect(r.order).toEqual([5, 1, 6]);
    expect(r.priorityCount).toBe(1);
  });
});
