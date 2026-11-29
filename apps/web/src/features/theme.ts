import { useEffect, useState } from 'react';
import { useAppSelector } from '../store';

/**
 * Sun's elevation above the horizon (degrees) at a place and time — NOAA's simplified
 * formulas, good to a fraction of a degree, which is plenty to pick a screen theme.
 */
export function sunElevation(date: Date, lat: number, lng: number): number {
  const rad = Math.PI / 180;
  const dayMs = 86_400_000;
  // Days since J2000.0 (2000-01-01 12:00 UTC).
  const d = (date.getTime() - Date.UTC(2000, 0, 1, 12)) / dayMs;
  const meanLong = (280.46 + 0.9856474 * d) % 360;
  const meanAnomaly = ((357.528 + 0.9856003 * d) % 360) * rad;
  const eclipticLong = (meanLong + 1.915 * Math.sin(meanAnomaly) + 0.02 * Math.sin(2 * meanAnomaly)) * rad;
  const obliquity = (23.439 - 0.0000004 * d) * rad;
  const declination = Math.asin(Math.sin(obliquity) * Math.sin(eclipticLong));
  const rightAscension = Math.atan2(Math.cos(obliquity) * Math.sin(eclipticLong), Math.cos(eclipticLong));
  // Local sidereal time → hour angle.
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const hourAngle = ((gmst * 15 + lng) * rad - rightAscension);
  const elevation = Math.asin(
    Math.sin(lat * rad) * Math.sin(declination) + Math.cos(lat * rad) * Math.cos(declination) * Math.cos(hourAngle),
  );
  return elevation / rad;
}

/**
 * Light screen while the sun is up (with a little margin), dark otherwise. Without a known
 * place, 7:00–19:00 local time stands in for daylight.
 */
export function autoTheme(date: Date, place: { lat: number; lng: number } | null): 'light' | 'dark' {
  if (!place) {
    const h = date.getHours();
    return h >= 7 && h < 19 ? 'light' : 'dark';
  }
  return sunElevation(date, place.lat, place.lng) > 3 ? 'light' : 'dark';
}

/** The theme on screen now: the driver's choice, or the sun's when it's Auto (rechecked each minute). */
export function useResolvedTheme(): 'light' | 'dark' {
  const theme = useAppSelector((s) => s.route.settings.theme);
  // Where the route is, for sunrise/sunset: any located stop will do.
  const place = useAppSelector((s) => {
    const g = Object.values(s.route.geo).find((r) => r.lat !== null && r.lng !== null);
    return g ? `${g.lat!.toFixed(2)},${g.lng!.toFixed(2)}` : null;
  });
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (theme !== 'auto') return;
    const timer = window.setInterval(() => setClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [theme]);
  if (theme !== 'auto') return theme;
  const [lat, lng] = place ? place.split(',').map(Number) : [];
  return autoTheme(new Date(clock), place ? { lat, lng } : null);
}
