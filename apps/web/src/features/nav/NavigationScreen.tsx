import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { sideOfArrival } from '@easy-ground/core';
import { useNavigateMutation, type NavigateResponse } from '../../store/api';
import { formatClock } from '../time';
import { drivePoint, houseNumberOf, navigationLinks, type StopMarker } from '../map/mapModel';
import { speak } from '../map/useDrivewayAlerts';
import type { DriverPosition, LocationStatus } from '../map/useDriverLocation';
import { ManeuverIcon } from './ManeuverIcon';
import {
  bearing,
  cumulative,
  dueAnnouncement,
  firstLine,
  formatDistance,
  meters,
  navProgress,
  speakable,
  spokenDistance,
  type Pt,
} from './navModel';

const NavMap = lazy(() => import('./NavMap'));

/** Within this distance of the stop's entry, the driver has arrived. */
const ARRIVED_M = 40;
/** Off the line by more than this (and the GPS accuracy) for a few fixes: route again. */
const OFF_ROUTE_M = 45;
const OFF_ROUTE_FIXES = 3;
const REROUTE_GAP_MS = 8_000;
const MUTE_KEY = 'easy-ground:nav-muted';

interface Route extends NavigateResponse {
  stopNumber: number;
  cum: number[];
  /** A new id per fetched route, so announcements are per route. */
  id: number;
}

interface Props {
  target: StopMarker;
  /** "Walgreens", when the stop is a business Google knows. */
  businessName?: string | null;
  /** Stops after this one, in order (for the "then" line and the count). */
  after: StopMarker[];
  me: DriverPosition | null;
  locationStatus: LocationStatus;
  onStartLocation: () => void;
  voice: boolean;
  onExit: () => void;
  onDelivered: () => void;
  undo: { label: string } | null;
  onUndo: () => void;
}

const readMuted = () => {
  try {
    return localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
};

/**
 * Turn-by-turn navigation to the current stop inside the app: the map follows the driver,
 * the next maneuver is on top (spoken too), and on arrival the stop's facts and "Delivered"
 * take over; after Delivered it goes on to the next stop by itself.
 */
export function NavigationScreen({ target, businessName, after, me, locationStatus, onStartLocation, voice, onExit, onDelivered, undo, onUndo }: Props) {
  const [fetchRoute] = useNavigateMutation();
  const [route, setRoute] = useState<Route | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [muted, setMuted] = useState(() => !voice || readMuted());
  const [inset, setInset] = useState({ top: 0, bottom: 0 });
  const [topEl, setTopEl] = useState<HTMLElement | null>(null);
  const [bottomEl, setBottomEl] = useState<HTMLElement | null>(null);
  const routeId = useRef(0);
  const inflight = useRef(false);
  const lastFetch = useRef(0);
  const offFixes = useRef(0);
  const hint = useRef(0);
  const said = useRef(new Set<string>());
  const arrivedFor = useRef<number | null>(null);
  // The last heading worth trusting (GPS heading is missing when stopped).
  const lastHeading = useRef(0);

  const dest: Pt = useMemo(() => {
    const p = drivePoint(target);
    return [p.lat, p.lng];
  }, [target]);
  const here: Pt | null = me ? [me.lat, me.lng] : null;

  const say = (key: string, text: string) => {
    if (said.current.has(key)) return;
    said.current.add(key);
    if (!muted) speak(text);
  };

  const requestRoute = async (reason: 'start' | 'reroute') => {
    if (!me || inflight.current) return;
    inflight.current = true;
    lastFetch.current = Date.now();
    try {
      const heading = me.heading ?? (me.speed && me.speed > 2 ? lastHeading.current : null);
      const data = await fetchRoute({ origin: { lat: me.lat, lng: me.lng }, destination: { lat: dest[0], lng: dest[1] }, heading }).unwrap();
      routeId.current += 1;
      hint.current = 0;
      offFixes.current = 0;
      setError(null);
      setRoute({ ...data, stopNumber: target.stopNumber, cum: cumulative(data.path), id: routeId.current });
      if (reason === 'reroute') say(`reroute:${routeId.current}`, 'Rerouting.');
      else if (data.steps[0]) say(`start:${routeId.current}`, speakable(data.steps[0].instruction));
    } catch {
      setError('Could not get directions. Retrying…');
    } finally {
      inflight.current = false;
    }
  };

  // A route for this stop as soon as there's a position; a new one when the stop changes.
  const needsRoute = !!me && (!route || route.stopNumber !== target.stopNumber);
  useEffect(() => {
    if (!needsRoute) return;
    if (route && route.stopNumber !== target.stopNumber) setRoute(null);
    void requestRoute('start');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsRoute, target.stopNumber]);

  // Retry a failed request now and then.
  useEffect(() => {
    if (!error) return;
    const t = window.setTimeout(() => void requestRoute('start'), 6_000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  const valid = route && route.stopNumber === target.stopNumber && route.path.length > 1 ? route : null;
  const progress = useMemo(
    () => (valid && here ? navProgress(valid.path, valid.cum, valid.steps, here, hint.current) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [valid, here?.[0], here?.[1]],
  );
  if (progress) hint.current = progress.alongM;

  const distToDest = here ? meters(here, dest) : null;
  const arrived = distToDest !== null && (distToDest <= ARRIVED_M || (!!progress && progress.remainingM < 25 && progress.offRouteM < ARRIVED_M));

  // The side of the street the house is on, from the direction the route arrives.
  const sideText = useMemo(() => {
    if (!valid || target.driveway?.isPrivate || !target.entry) return null;
    const p = valid.path;
    // A point ~30 m before the end gives the direction of the last stretch.
    let i = p.length - 2;
    while (i > 0 && meters(p[i], dest) < 30) i--;
    if (i < 0) return null;
    return sideOfArrival({ latitude: p[i][0], longitude: p[i][1] }, { latitude: dest[0], longitude: dest[1] }, { latitude: target.lat, longitude: target.lng });
  }, [valid, target, dest]);

  // Heading for the arrow: GPS while moving, else the road the driver is on.
  if (me?.heading != null && (me.speed ?? 0) > 1) lastHeading.current = me.heading;
  else if (progress) lastHeading.current = progress.roadBearing;
  const heading = lastHeading.current;

  // Off the route: count bad fixes, then ask for a new route (not too often).
  useEffect(() => {
    if (!progress || !me || arrived) return;
    const tolerance = Math.max(OFF_ROUTE_M, Math.min(me.accuracy, 100));
    offFixes.current = progress.offRouteM > tolerance ? offFixes.current + 1 : 0;
    if (offFixes.current >= OFF_ROUTE_FIXES && Date.now() - lastFetch.current > REROUTE_GAP_MS) void requestRoute('reroute');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress]);

  // Spoken directions for the next maneuver.
  useEffect(() => {
    if (!progress || !valid || arrived) return;
    const step = valid.steps[progress.stepIndex];
    if (progress.next) {
      const due = dueAnnouncement(progress.toManeuverM, me?.speed ?? null, step?.distance_m ?? 0);
      if (!due) return;
      const key = `${valid.id}:${progress.stepIndex}`;
      const text = speakable(progress.next.instruction);
      if (due === 'now') {
        if (!said.current.has(`${key}:near`)) say(`${key}:now`, text);
      } else {
        say(`${key}:${due}`, `In ${spokenDistance(progress.toManeuverM)}, ${text.charAt(0).toLowerCase()}${text.slice(1)}`);
        if (due === 'near') said.current.add(`${key}:far`);
      }
    } else if (progress.remainingM < Math.max(80, (me?.speed ?? 8) * 8)) {
      say(`${valid.id}:arriving`, `Arriving at ${businessName ?? houseNumberOf(target.stop.addressRaw) ?? 'the stop'}${sideText ? `, on the ${sideText}` : ''}.`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress, arrived]);

  // Arrived: buzz and say it once per stop.
  useEffect(() => {
    if (!arrived || arrivedFor.current === target.stopNumber) return;
    arrivedFor.current = target.stopNumber;
    navigator.vibrate?.([120, 80, 120]);
    const house = houseNumberOf(target.stop.addressRaw);
    if (!muted) speak(`You have arrived${businessName ? ` at ${businessName}` : house ? ` at ${house}` : ''}.${sideText ? ` House on the ${sideText}.` : ''}`);
  }, [arrived, target, sideText, muted, businessName]);

  // Keep the screen on while navigating.
  useEffect(() => {
    if (!('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const request = () =>
      navigator.wakeLock
        .request('screen')
        .then((l) => {
          if (cancelled) void l.release();
          else lock = l;
        })
        .catch(() => undefined);
    const onVisible = () => document.visibilityState === 'visible' && request();
    void request();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release().catch(() => undefined);
    };
  }, []);

  // Overlay sizes, so the map keeps the driver in the visible part.
  useEffect(() => {
    const remeasure = () => {
      const next = { top: topEl ? topEl.getBoundingClientRect().bottom : 0, bottom: bottomEl?.offsetHeight ?? 0 };
      setInset((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
    };
    const observer = new ResizeObserver(remeasure);
    if (topEl) observer.observe(topEl);
    if (bottomEl) observer.observe(bottomEl);
    remeasure();
    return () => observer.disconnect();
  }, [topEl, bottomEl]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    try {
      if (next) localStorage.setItem(MUTE_KEY, '1');
      else localStorage.removeItem(MUTE_KEY);
    } catch {
      // Not remembered: fine.
    }
    if (!next) speak('Voice on.'); // also unlocks speech on iOS (needs a tap)
    else window.speechSynthesis?.cancel();
  };

  // Path index the driver has passed (for the faded part of the line).
  const doneIndex = useMemo(() => {
    if (!valid || !progress) return 0;
    let i = 0;
    while (i < valid.cum.length - 1 && valid.cum[i + 1] <= progress.alongM) i++;
    return i;
  }, [valid, progress]);

  const remainingM = progress?.remainingM ?? valid?.distance_m ?? null;
  const remainingS = valid && remainingM !== null && valid.distance_m > 0 ? (valid.duration_s * remainingM) / valid.distance_m : null;
  const house = houseNumberOf(target.stop.addressRaw);
  const street = house ? target.stop.addressRaw.trimStart().slice(house.length).trim() : target.stop.addressRaw;
  const links = navigationLinks(dest[0], dest[1]);
  // The maneuver after the next one, when it comes right after (a quick left then right).
  const thenStep = valid && progress?.next ? valid.steps[progress.stepIndex + 2] : null;
  const showThen = !!thenStep && !!progress?.next && progress.next.distance_m < 150;

  let banner: { icon: string; distance: string | null; text: string };
  if (arrived) banner = { icon: 'ARRIVE', distance: null, text: `Arrived${sideText ? ` · house on the ${sideText.toUpperCase()}` : ''}` };
  else if (progress?.next) banner = { icon: progress.next.maneuver, distance: formatDistance(progress.toManeuverM), text: firstLine(progress.next.instruction) };
  else if (progress) banner = { icon: 'ARRIVE', distance: formatDistance(progress.toManeuverM), text: `${house ?? 'Stop'} ${street}${sideText ? ` · on the ${sideText}` : ''}` };
  else if (locationStatus !== 'on') banner = { icon: 'STRAIGHT', distance: null, text: 'Turn on your location to start' };
  else banner = { icon: 'STRAIGHT', distance: null, text: error ?? 'Getting directions…' };

  return (
    <section className={`nav-screen${arrived ? ' arrived' : ''}`}>
      <Suspense fallback={<div className="nav-map placeholder">Loading map…</div>}>
        <NavMap
          // Close to the line, the arrow sits on the road (GPS wobbles a few meters).
          me={progress && progress.offRouteM < 25 ? progress.snapped : here}
          heading={heading}
          path={valid?.path ?? null}
          doneIndex={doneIndex}
          dest={dest}
          destLabel={house ?? String(target.stopNumber)}
          follow={follow && !!here}
          onUserPan={() => setFollow(false)}
          inset={inset}
        />
      </Suspense>

      <div className="nav-top" ref={setTopEl}>
        <div className={`nav-banner${arrived ? ' is-arrived' : ''}`} role="status" aria-live="polite">
          <span className="nav-icon">
            <ManeuverIcon maneuver={banner.icon} size={44} />
          </span>
          <div className="nav-banner-text">
            {banner.distance && <strong className="nav-distance">{banner.distance}</strong>}
            <span className="nav-instruction">{banner.text}</span>
          </div>
        </div>
        {showThen && (
          <div className="nav-then pill">
            Then <ManeuverIcon maneuver={thenStep!.maneuver} size={20} />
          </div>
        )}
        {locationStatus !== 'on' && (
          <button className="pill nav-note" onClick={onStartLocation} disabled={locationStatus === 'locating'}>
            {locationStatus === 'locating' ? 'Finding your location…' : 'Turn on location'}
          </button>
        )}
        {error && valid && <p className="pill nav-note amber-text">{error}</p>}
      </div>

      {!follow && here && (
        <button className="pill nav-recenter" onClick={() => setFollow(true)} style={{ bottom: inset.bottom + 12 }}>
          ◎ Re-center
        </button>
      )}

      <div className="nav-bottom" ref={setBottomEl}>
        {undo && (
          <div className="undo-toast" role="status">
            <span>Delivered {undo.label}</span>
            <button className="undo-btn" onClick={onUndo}>Undo</button>
          </div>
        )}
        <div className="nav-trip">
          <div className="nav-eta">
            <strong>{remainingS !== null ? formatClock(Date.now() + remainingS * 1000) : '—'}</strong>
            <span className="muted">
              {remainingS !== null && <>{Math.max(1, Math.round(remainingS / 60))} min · </>}
              {remainingM !== null && formatDistance(remainingM)}
            </span>
          </div>
          <div className="nav-stop">
            {businessName && <span className="nav-business">🏢 {businessName}</span>}
            <strong>
              {house && <span className="nav-house">{house}</span>} {street}
            </strong>
            <span className="muted small">
              SID <b className="text">{target.stop.shelfId ?? '—'}</b> · {target.stop.packageCount} pkg{target.stop.packageCount === 1 ? '' : 's'}
              {after.length > 0 && <> · {after.length} more after</>}
            </span>
          </div>
        </div>
        {target.stop.customerNotes && arrived && (
          <div className="side-bar notes-bar">
            <span aria-hidden>✎</span> {target.stop.customerNotes}
          </div>
        )}
        <div className="nav-actions">
          <button className="button nav-exit" onClick={onExit} aria-label="Exit navigation">
            ✕
          </button>
          <button className="button nav-mute" onClick={toggleMute} aria-label={muted ? 'Voice on' : 'Mute voice'} aria-pressed={!muted}>
            {muted ? '🔇' : '🔊'}
          </button>
          <a className="button nav-ext" href={links.google} target="_blank" rel="noreferrer" title="Open this stop in Google Maps">
            Google ↗
          </a>
          <button className={`button done-btn nav-done${arrived ? ' big' : ''}`} onClick={onDelivered}>
            Delivered ✓
          </button>
        </div>
      </div>
    </section>
  );
}
