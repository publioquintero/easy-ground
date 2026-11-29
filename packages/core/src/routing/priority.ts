import type { LatLng } from '../model';
import { optimizeRoute, type OptimizeOptions, type OptimizeResult, type RoutePoint } from './optimize';

/**
 * Priority stops (businesses, pickups) first, then the rest: each group is optimized on its
 * own, and the second one starts where the first one ends.
 */
export function optimizeWithPriority(
  points: RoutePoint[],
  priorityIds: ReadonlySet<number>,
  options: OptimizeOptions = {},
): OptimizeResult & { priorityCount: number } {
  const priority = points.filter((p) => priorityIds.has(p.id));
  const rest = points.filter((p) => !priorityIds.has(p.id));
  if (priority.length === 0 || rest.length === 0) {
    return { ...optimizeRoute(points, options), priorityCount: priority.length };
  }
  const first = optimizeRoute(priority, options);
  const last = priority.find((p) => p.id === first.order.at(-1))!;
  const from: LatLng = { latitude: last.latitude, longitude: last.longitude };
  const second = optimizeRoute(rest, { ...options, start: from });
  const sideOn = first.leftArrivals !== undefined || second.leftArrivals !== undefined;
  return {
    order: [...first.order, ...second.order],
    distance: first.distance + second.distance,
    priorityCount: priority.length,
    ...(sideOn && {
      leftArrivals: (first.leftArrivals ?? 0) + (second.leftArrivals ?? 0),
      sideExtra: (first.sideExtra ?? 0) + (second.sideExtra ?? 0),
    }),
  };
}

/**
 * Load-zone group of a SID, for "do these first": "FL" when it has FL in it, else its first
 * character ("1203" → "1", "2B4" → "2"). Null when the stop has no SID.
 */
export function shelfGroup(shelfId: string | null | undefined): string | null {
  const s = (shelfId ?? '').trim().toUpperCase();
  if (!s) return null;
  return s.includes('FL') ? 'FL' : s[0];
}

/** Groups sorted for display: numbers first (1, 2, …), then letters, FL last. */
export function sortShelfGroups(groups: Iterable<string>): string[] {
  const rank = (g: string) => (g === 'FL' ? 2 : /^\d$/.test(g) ? 0 : 1);
  return [...new Set(groups)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/**
 * Visit the points one group after another (the driver's chosen SID groups first, then the
 * rest): each group is optimized on its own, priority stops first inside it, and starts
 * where the previous group ended. Empty groups are skipped.
 */
export function optimizeInGroups(
  groups: RoutePoint[][],
  priorityIds: ReadonlySet<number>,
  options: OptimizeOptions = {},
): OptimizeResult & { priorityCount: number } {
  const order: number[] = [];
  let distance = 0;
  let priorityCount = 0;
  let leftArrivals: number | undefined;
  let sideExtra: number | undefined;
  let start = options.start;
  for (const group of groups) {
    if (group.length === 0) continue;
    const r = optimizeWithPriority(group, priorityIds, { ...options, start });
    order.push(...r.order);
    distance += r.distance;
    priorityCount += r.priorityCount;
    if (r.leftArrivals !== undefined) leftArrivals = (leftArrivals ?? 0) + r.leftArrivals;
    if (r.sideExtra !== undefined) sideExtra = (sideExtra ?? 0) + r.sideExtra;
    const last = group.find((p) => p.id === r.order.at(-1))!;
    start = { latitude: last.latitude, longitude: last.longitude };
  }
  return { order, distance, priorityCount, ...(leftArrivals !== undefined && { leftArrivals, sideExtra: sideExtra ?? 0 }) };
}
