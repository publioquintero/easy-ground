import { describe, expect, it } from 'vitest';
import type { NavStep } from '../../store/api';
import { cumulative, dueAnnouncement, formatDistance, navProgress, speakable, spokenDistance, type Pt } from './navModel';

// North 0.001° (~111 m) per point, then east along the same latitude.
const path: Pt[] = [
  [40, -112],
  [40.001, -112],
  [40.002, -112],
  [40.002, -111.999],
  [40.002, -111.998],
];
const steps: NavStep[] = [
  { instruction: 'Head north', maneuver: 'DEPART', distance_m: 222, duration_s: 20, end_index: 2 },
  { instruction: 'Turn right onto Main St', maneuver: 'TURN_RIGHT', distance_m: 170, duration_s: 15, end_index: 4 },
];
const cum = cumulative(path);

describe('navProgress', () => {
  it('tracks the step, the next maneuver and what is left', () => {
    const p = navProgress(path, cum, steps, [40.0015, -112.00001]);
    expect(p.stepIndex).toBe(0);
    expect(p.next?.maneuver).toBe('TURN_RIGHT');
    expect(p.toManeuverM).toBeGreaterThan(50);
    expect(p.toManeuverM).toBeLessThan(60);
    expect(p.offRouteM).toBeLessThan(2);
    expect(p.remainingM).toBeCloseTo(cum[4] - p.alongM, 5);
    expect(p.roadBearing).toBeCloseTo(0, 0);
  });

  it('on the last step counts down to the destination', () => {
    const p = navProgress(path, cum, steps, [40.002, -111.9985]);
    expect(p.stepIndex).toBe(1);
    expect(p.next).toBeNull();
    expect(p.toManeuverM).toBeCloseTo(p.remainingM, 5);
    expect(p.roadBearing).toBeCloseTo(90, 0);
  });

  it('reports how far off the route the driver is', () => {
    const p = navProgress(path, cum, steps, [40.001, -111.998]);
    expect(p.offRouteM).toBeGreaterThan(80);
  });
});

describe('distances', () => {
  it('reads like a driver would', () => {
    expect(formatDistance(30)).toBe('100 ft');
    expect(formatDistance(150)).toBe('500 ft');
    expect(formatDistance(800)).toBe('0.5 mi');
    expect(formatDistance(20_000)).toBe('12 mi');
    expect(spokenDistance(150)).toBe('500 feet');
    expect(spokenDistance(800)).toBe('half a mile');
    expect(spokenDistance(3200)).toBe('2 miles');
  });

  it('expands street abbreviations for speech and drops the second line', () => {
    expect(speakable('Turn right onto N Lake Mountain Rd\nContinue to follow it')).toBe('Turn right onto North Lake Mountain Road');
  });
});

describe('dueAnnouncement', () => {
  it('warns early on long fast steps, then near, then at the turn', () => {
    expect(dueAnnouncement(700, 20, 3000)).toBe('far');
    expect(dueAnnouncement(150, 20, 3000)).toBe('near');
    expect(dueAnnouncement(15, 5, 300)).toBe('now');
    expect(dueAnnouncement(300, 10, 400)).toBeNull();
  });
});
