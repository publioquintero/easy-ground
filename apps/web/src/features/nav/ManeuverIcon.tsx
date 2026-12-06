/** Arrow for a Google-style maneuver name (TURN_LEFT, TURN_SLIGHT_RIGHT, UTURN_LEFT…). */
export function ManeuverIcon({ maneuver, size = 48 }: { maneuver: string; size?: number }) {
  const m = maneuver.toUpperCase();
  const left = m.includes('LEFT');
  let d: string;
  if (m === 'ARRIVE') d = 'M12 21s-6-5.6-6-10a6 6 0 0 1 12 0c0 4.4-6 10-6 10Z M12 8.5v3';
  else if (m.includes('UTURN')) d = 'M16 21V10a4 4 0 0 0-8 0v6 M4 13l4 4 4-4';
  else if (m.includes('ROUNDABOUT')) d = 'M12 21v-6 M12 15a3.5 3.5 0 1 1 3.5-3.5 M15.5 11.5 19 5 M14.5 5H19v4.5';
  else if (m.includes('SHARP')) d = 'M8 3v9l9 8 M11 20h6v-6';
  else if (m.includes('SLIGHT') || m.includes('RAMP') || m.includes('FORK') || m.includes('KEEP')) d = 'M9 21v-7l7-8 M11 6h5v5';
  else if (m.includes('MERGE')) d = 'M8 21v-5c0-3 8-5 8-10 M12 6h4v4 M16 21v-5';
  else if (m.includes('TURN')) d = 'M7 21v-8a4 4 0 0 1 4-4h8 M15 5l4 4-4 4';
  else d = 'M12 21V4 M6 10l6-6 6 6';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} transform={left ? 'translate(24 0) scale(-1 1)' : undefined} />
    </svg>
  );
}
