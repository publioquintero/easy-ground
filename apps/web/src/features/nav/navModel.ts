import type { NavStep } from '../../store/api';

/** A point as the map draws it: [lat, lng]. */
export type Pt = [number, number];

const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Local flat projection around `origin` (meters east, north): exact enough within a few km. */
function toXY(p: Pt, origin: Pt): [number, number] {
  return [rad(p[1] - origin[1]) * R * Math.cos(rad(origin[0])), rad(p[0] - origin[0]) * R];
}

export function meters(a: Pt, b: Pt): number {
  const [x, y] = toXY(b, a);
  return Math.hypot(x, y);
}

/** Compass bearing a → b in degrees (0 = north, 90 = east). */
export function bearing(a: Pt, b: Pt): number {
  const [x, y] = toXY(b, a);
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

/** Distance from the start of the path to each of its points. */
export function cumulative(path: Pt[]): number[] {
  const out = [0];
  for (let i = 1; i < path.length; i++) out.push(out[i - 1] + meters(path[i - 1], path[i]));
  return out;
}

export interface NavProgress {
  /** How far along the path the driver is (meters), projected onto the nearest segment. */
  alongM: number;
  /** Distance from the driver to the path: large means off route. */
  offRouteM: number;
  /** Meters left to the destination. */
  remainingM: number;
  /** The step being driven now. */
  stepIndex: number;
  /** The next maneuver (the start of the next step); null on the last step. */
  next: NavStep | null;
  /** Meters to the next maneuver, or to the destination on the last step. */
  toManeuverM: number;
  /** Direction of the road where the driver is (degrees), for the arrow when GPS has no heading. */
  roadBearing: number;
  /** The projected point on the path. */
  snapped: Pt;
}

/**
 * Where the driver is on the route. `hintM` (the last progress) keeps the match from jumping
 * to a parallel part of the path the route also uses (out and back on the same street).
 */
export function navProgress(path: Pt[], cum: number[], steps: NavStep[], me: Pt, hintM = 0): NavProgress {
  let best = { d: Infinity, along: 0, seg: 0, snapped: path[0] };
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const [bx, by] = toXY(path[i + 1], a);
    const [px, py] = toXY(me, a);
    const len2 = bx * bx + by * by;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
    const d = Math.hypot(px - t * bx, py - t * by);
    const along = cum[i] + t * Math.sqrt(len2);
    // A small penalty for going backwards along the route: ties go to the part ahead.
    const score = d + (along < hintM - 30 ? 25 : 0);
    if (score < best.d) {
      const snapped: Pt = [a[0] + t * (path[i + 1][0] - a[0]), a[1] + t * (path[i + 1][1] - a[1])];
      best = { d: score, along, seg: i, snapped };
    }
  }
  const offRouteM = meters(me, best.snapped);
  const total = cum[cum.length - 1] ?? 0;
  // The step whose end is still ahead of the driver.
  let stepIndex = steps.findIndex((s) => cum[s.end_index] > best.along + 1);
  if (stepIndex < 0) stepIndex = steps.length - 1;
  const step = steps[stepIndex];
  const next = steps[stepIndex + 1] ?? null;
  const toManeuverM = Math.max(0, (step ? cum[step.end_index] : total) - best.along);
  const segEnd = Math.min(best.seg + 1, path.length - 1);
  return {
    alongM: best.along,
    offRouteM,
    remainingM: Math.max(0, total - best.along),
    stepIndex,
    next,
    toManeuverM,
    roadBearing: path.length > 1 ? bearing(path[best.seg], path[segEnd]) : 0,
    snapped: best.snapped,
  };
}

/** US units, rounded the way a driver reads them: "450 ft", "0.3 mi", "12 mi". */
export function formatDistance(m: number): string {
  const ft = m * 3.28084;
  if (ft < 1000) return `${Math.max(10, Math.round(ft / (ft < 300 ? 10 : 50)) * (ft < 300 ? 10 : 50))} ft`;
  const mi = m / 1609.344;
  return mi < 10 ? `${mi.toFixed(1)} mi` : `${Math.round(mi)} mi`;
}

/** The same, for speech: "500 feet", "a quarter mile", "half a mile", "1.2 miles". */
export function spokenDistance(m: number): string {
  const ft = m * 3.28084;
  if (ft < 1000) return `${Math.round(ft / 100) * 100 || 50} feet`;
  const mi = m / 1609.344;
  if (mi < 0.35) return 'a quarter mile';
  if (mi < 0.65) return 'half a mile';
  if (mi < 0.85) return 'three quarters of a mile';
  return `${mi.toFixed(1).replace(/\.0$/, '')} mile${mi >= 1.05 ? 's' : ''}`;
}

/** Google puts a second line in some instructions ("Continue to follow…"): the first is the maneuver. */
export const firstLine = (instruction: string) => instruction.split('\n')[0].trim();

/** Driving directions read aloud: "Turn right onto N Main St" → with expanded abbreviations. */
export function speakable(instruction: string): string {
  const words: Record<string, string> = {
    N: 'North', S: 'South', E: 'East', W: 'West', St: 'Street', Rd: 'Road', Ave: 'Avenue', Dr: 'Drive',
    Ln: 'Lane', Blvd: 'Boulevard', Ct: 'Court', Pl: 'Place', Pkwy: 'Parkway', Hwy: 'Highway', Cir: 'Circle', Trl: 'Trail',
  };
  return firstLine(instruction).replace(/\b(N|S|E|W|St|Rd|Ave|Dr|Ln|Blvd|Ct|Pl|Pkwy|Hwy|Cir|Trl)\b\.?/g, (w, k: string) => words[k] ?? w);
}

export type Announcement = 'far' | 'near' | 'now';

/**
 * Which announcement is due for the next maneuver, given the distance to it and the speed:
 * "far" ~half a mile out on fast roads, "near" ~10 s out (at least 60 m), "now" at the turn.
 */
export function dueAnnouncement(toManeuverM: number, speedMps: number | null, stepLengthM: number): Announcement | null {
  const v = Math.max(speedMps ?? 0, 8);
  const near = Math.max(60, v * 10);
  if (toManeuverM <= 20) return 'now';
  if (toManeuverM <= near) return 'near';
  if (stepLengthM > 1200 && toManeuverM <= 800 && toManeuverM > near * 2) return 'far';
  return null;
}

/**
 * The banner text the way Google shows it: the road you're turning onto, big, and the verb
 * underneath. "Turn right onto N Main St" → { road: "N Main St", action: "Turn right" }.
 */
export function splitInstruction(instruction: string): { road: string | null; action: string } {
  const line = firstLine(instruction);
  const m = line.match(/^(.*?)\s+(?:onto|on|to stay on|toward|towards)\s+(.+)$/i);
  if (!m || m[2].length < 2) return { road: null, action: line };
  return { road: m[2].replace(/\.$/, ''), action: m[1] };
}

export type StopStage = 'approach' | 'arriving';

/**
 * How close the stop is, for the alerts: "approach" ~20 s out (at least 250 m), "arriving"
 * ~8 s out (at least 80 m). Speed in m/s; unknown or slow counts as city speed.
 */
export function stopStage(remainingM: number, speedMps: number | null): StopStage | null {
  const v = Math.max(speedMps ?? 0, 8);
  if (remainingM <= Math.max(80, v * 8)) return 'arriving';
  if (remainingM <= Math.max(250, v * 20)) return 'approach';
  return null;
}

/** Approach window (meters) for the stop, the size of the countdown bar. */
export const approachWindow = (speedMps: number | null) => Math.max(250, Math.max(speedMps ?? 0, 8) * 20);
