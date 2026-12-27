import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { sideOfArrival, type AttemptReason } from '@easy-ground/core';
import { useNavigateMutation, type NavigateResponse } from '../../store/api';
import { formatClock } from '../time';
import { drivePoint, houseNumberOf, locationWarning, navigationLinks, type StopMarker } from '../map/mapModel';
import { setVoiceSuppressed, speak } from '../map/useDrivewayAlerts';
import type { DriverPosition, LocationStatus } from '../map/useDriverLocation';
import { ManeuverIcon } from './ManeuverIcon';
import { AttemptPicker } from '../AttemptPicker';
import { chime, unlockAudio, type ChimeKind } from './navSound';
import {
  bearing,
  cumulative,
  dueAnnouncement,
  firstLine,
  formatDistance,
  meters,
  navProgress,
  approachWindow,
  speakable,
  splitInstruction,
  spokenDistance,
  stopStage,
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
  /** "Private driveway in 120 meters…", from the driveway geofences. */
  drivewayMessage?: string | null;
  onExit: () => void;
  onDelivered: () => void;
  /** Went there but couldn't deliver, and why. */
  onNotDelivered: (reason: AttemptReason) => void;
  undo: { label: string } | null;
  onUndo: () => void;
}

type Tone = 'info' | 'warn' | 'arrive';
interface Toast {
  id: number;
  tone: Tone;
  title: string;
  detail?: string;
}
const TOAST_MS = 7_000;
const CHIME_FOR: Record<Tone, ChimeKind> = { info: 'alert', warn: 'warn', arrive: 'arrive' };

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
export function NavigationScreen({ target, businessName, after, me, locationStatus, onStartLocation, voice, drivewayMessage, onExit, onDelivered, onNotDelivered, undo, onUndo }: Props) {
  const [fetchRoute] = useNavigateMutation();
  const [route, setRoute] = useState<Route | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [muted, setMuted] = useState(() => !voice || readMuted());
  const [toast, setToast] = useState<Toast | null>(null);
  const [overview, setOverview] = useState(0);
  const toastId = useRef(0);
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
  // The "why not delivered" choices, closed again for each new stop.
  const [failOpen, setFailOpen] = useState(false);
  useEffect(() => setFailOpen(false), [target.stopNumber]);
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

  /** An alert seen and heard: a card under the banner, a chime, then the voice. */
  const announce = (key: string, text: string | null, card: Omit<Toast, 'id'> | null) => {
    if (said.current.has(key)) return;
    said.current.add(key);
    if (card) setToast({ ...card, id: ++toastId.current });
    if (muted) return;
    chime(CHIME_FOR[card?.tone ?? 'info']);
    if (text) window.setTimeout(() => speak(text), 380);
  };

  // Cards go away on their own.
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast((cur) => (cur?.id === toast.id ? null : cur)), TOAST_MS);
    return () => window.clearTimeout(t);
  }, [toast]);

  // The mute button also quiets the driveway alerts while navigating.
  useEffect(() => {
    setVoiceSuppressed(muted);
    return () => setVoiceSuppressed(false);
  }, [muted]);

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
      if (reason === 'reroute') announce(`reroute:${routeId.current}`, 'Rerouting.', { tone: 'warn', title: 'Rerouting', detail: 'New route to the stop' });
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

  // The map point may not be the house (estimated by Google): the driver has to look for it.
  const warning = useMemo(() => locationWarning(target), [target]);

  // The side of the street the house is on, from the direction the route arrives.
  const sideText = useMemo(() => {
    // An uncertain point doesn't tell the side of the street.
    if (!valid || target.driveway?.isPrivate || !target.entry || warning) return null;
    const p = valid.path;
    // A point ~30 m before the end gives the direction of the last stretch.
    let i = p.length - 2;
    while (i > 0 && meters(p[i], dest) < 30) i--;
    if (i < 0) return null;
    return sideOfArrival({ latitude: p[i][0], longitude: p[i][1] }, { latitude: dest[0], longitude: dest[1] }, { latitude: target.lat, longitude: target.lng });
  }, [valid, target, dest, warning]);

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
      const key = `${valid.id}:${progress.stepIndex}`;
      const text = speakable(progress.next.instruction);
      // A turn instruction said just now: the stop alerts wait for the next fix.
      const fresh = !!due && !said.current.has(`${key}:${due}`) && !(due === 'now' && said.current.has(`${key}:near`));
      if (!due) {
        // Nothing to say about the turn: the stop alerts below may still be due.
      } else if (due === 'now') {
        if (!said.current.has(`${key}:near`)) say(`${key}:now`, text);
      } else {
        say(`${key}:${due}`, `In ${spokenDistance(progress.toManeuverM)}, ${text.charAt(0).toLowerCase()}${text.slice(1)}`);
        if (due === 'near') said.current.add(`${key}:far`);
      }
      if (fresh) return;
    }
    const stage = stopStage(progress.remainingM, me?.speed ?? null);
    const name = businessName ?? houseNumberOf(target.stop.addressRaw) ?? 'the stop';
    const side = sideText ? `, on the ${sideText}` : '';
    if (stage === 'arriving' && !progress.next) {
      announce(`${target.stopNumber}:arriving`, `Arriving at ${name}${side}.`, {
        tone: 'arrive',
        title: `Arriving · ${name}`,
        detail: sideText ? `House on the ${sideText.toUpperCase()}` : undefined,
      });
    } else if (stage === 'approach' && (valid.distance_m > approachWindow(me?.speed ?? null) + 100)) {
      announce(`${target.stopNumber}:approach`, `Your stop is in ${spokenDistance(progress.remainingM)}${side}. ${name}.`, null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress, arrived]);

  // Arrived: buzz and say it once per stop.
  useEffect(() => {
    if (!arrived || arrivedFor.current === target.stopNumber) return;
    arrivedFor.current = target.stopNumber;
    navigator.vibrate?.([120, 80, 120]);
    const house = houseNumberOf(target.stop.addressRaw);
    setToast(null);
    if (!muted) chime('arrive');
    if (!muted) window.setTimeout(() => speak(`You have arrived${businessName ? ` at ${businessName}` : house ? ` at ${house}` : ''}.${sideText ? ` House on the ${sideText}.` : ''}${warning ? ` ${warning.title}. ${warning.detail}.` : ''}`), 420);
  }, [arrived, target, sideText, muted, businessName, warning]);

  // On to the next stop after Delivered: say where.
  const firstStop = useRef(target.stopNumber);
  useEffect(() => {
    if (target.stopNumber === firstStop.current) return;
    const house = houseNumberOf(target.stop.addressRaw);
    const pk = target.stop.packageCount;
    announce(
      `next:${target.stopNumber}`,
      `Next stop: ${businessName ?? speakable(target.stop.addressRaw)}. ${pk} package${pk === 1 ? '' : 's'}.`,
      { tone: 'info', title: `Next stop · ${house ?? `#${target.stopNumber}`}`, detail: `${businessName ? `${businessName} · ` : ''}${pk} pkg${pk === 1 ? '' : 's'}` },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.stopNumber]);

  // Private driveway ahead (the voice comes from the driveway geofences).
  useEffect(() => {
    if (!drivewayMessage) return;
    setToast({ id: ++toastId.current, tone: 'warn', title: 'Private driveway ahead', detail: drivewayMessage });
    if (!muted) chime('warn');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drivewayMessage]);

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
    unlockAudio();
    setVoiceSuppressed(next);
    setMuted(next);
    try {
      if (next) localStorage.setItem(MUTE_KEY, '1');
      else localStorage.removeItem(MUTE_KEY);
    } catch {
      // Not remembered: fine.
    }
    if (!next) speak('Voice on.', { force: true }); // also unlocks speech on iOS (needs a tap)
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

  // Banner: the road big, the maneuver under it, the arrow and distance on the left (Google style).
  let banner: { icon: string; distance: string | null; road: string; action: string | null };
  if (arrived) banner = { icon: 'ARRIVE', distance: null, road: "You've arrived", action: `${businessName ?? `${house ?? ''} ${street}`.trim()}${sideText ? ` · on the ${sideText}` : ''}` };
  else if (progress?.next) {
    const { road, action } = splitInstruction(progress.next.instruction);
    banner = { icon: progress.next.maneuver, distance: formatDistance(progress.toManeuverM), road: road ?? action, action: road ? action : null };
  } else if (progress) banner = { icon: 'ARRIVE', distance: formatDistance(progress.toManeuverM), road: businessName ?? `${house ?? 'Stop'} ${street}`, action: `Your stop${sideText ? ` is on the ${sideText}` : ''}` };
  else if (locationStatus !== 'on') banner = { icon: 'STRAIGHT', distance: null, road: 'Turn on your location', action: 'to start directions' };
  else banner = { icon: 'STRAIGHT', distance: null, road: error ?? 'Getting directions…', action: null };

  // The stop is close: a live countdown card under the banner.
  const stage = !arrived && progress ? stopStage(progress.remainingM, me?.speed ?? null) : null;
  const windowM = approachWindow(me?.speed ?? null);
  const nearFill = stage && progress ? Math.min(1, Math.max(0.04, 1 - progress.remainingM / windowM)) : 0;
  const mph = me?.speed != null && me.speed >= 0 ? Math.round(me.speed * 2.23694) : null;
  const pkgs = target.stop.packageCount;

  return (
    <section className={`nav-screen${arrived ? ' arrived' : ''}`} onPointerDown={unlockAudio}>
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
          overview={overview}
          speed={me?.speed ?? null}
        />
      </Suspense>

      <div className="nav-top" ref={setTopEl}>
        <div className={`nav-banner${arrived ? ' is-arrived' : ''}`} role="status" aria-live="polite">
          <div className="nav-banner-main">
            <div className="nav-maneuver">
              <ManeuverIcon maneuver={banner.icon} size={48} />
              {banner.distance && <strong className="nav-distance">{banner.distance}</strong>}
            </div>
            <div className="nav-banner-text">
              <span className="nav-road">{banner.road}</span>
              {banner.action && <span className="nav-action">{banner.action}</span>}
            </div>
          </div>
          {showThen && !arrived && (
            <div className="nav-then">
              Then <ManeuverIcon maneuver={thenStep!.maneuver} size={22} />
            </div>
          )}
        </div>

        {warning && (
          <div className="nav-alert tone-warn" role="status">
            <span className="nav-alert-icon" aria-hidden>!</span>
            <div className="nav-alert-text">
              <strong>{warning.title}</strong>
              <span>{warning.detail}</span>
            </div>
          </div>
        )}

        {stage && progress && (
          <div className={`nav-alert nav-near tone-${stage === 'arriving' ? 'arrive' : 'info'}`} role="status">
            <span className="nav-alert-icon" aria-hidden>
              <ManeuverIcon maneuver="ARRIVE" size={24} />
            </span>
            <div className="nav-alert-text">
              <strong>
                {stage === 'arriving' ? 'Arriving' : 'Stop ahead'} · {formatDistance(progress.remainingM)}
              </strong>
              <span>
                {house ?? `#${target.stopNumber}`} {businessName ?? street}
                {sideText && <b className="nav-side"> · {sideText.toUpperCase()} side</b>}
              </span>
              <span className="nav-near-bar" aria-hidden>
                <span style={{ transform: `scaleX(${nearFill})` }} />
              </span>
            </div>
          </div>
        )}

        {toast && (
          <div key={toast.id} className={`nav-alert nav-toast tone-${toast.tone}`} role="alert" onClick={() => setToast(null)}>
            <span className="nav-alert-icon" aria-hidden>
              {toast.tone === 'warn' ? '!' : toast.tone === 'arrive' ? '✓' : 'i'}
            </span>
            <div className="nav-alert-text">
              <strong>{toast.title}</strong>
              {toast.detail && <span>{toast.detail}</span>}
            </div>
          </div>
        )}

        {locationStatus !== 'on' && (
          <button className="pill nav-note" onClick={onStartLocation} disabled={locationStatus === 'locating'}>
            {locationStatus === 'locating' ? 'Finding your location…' : 'Turn on location'}
          </button>
        )}
        {error && valid && <p className="pill nav-note amber-text">{error}</p>}
      </div>

      {/* Round buttons on the right, like the map apps. */}
      <div className="nav-fabs" style={{ top: inset.top + 12 }}>
        <button className={`nav-fab${muted ? ' off' : ''}`} onClick={toggleMute} aria-label={muted ? 'Voice on' : 'Mute voice'} aria-pressed={!muted}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M4 9v6h4l5 4V5L8 9H4Z" fill="currentColor" />
            {muted ? <path d="m17 9 5 6 M22 9l-5 6" /> : <path d="M16.5 8.5a5 5 0 0 1 0 7 M19 6a8.5 8.5 0 0 1 0 12" />}
          </svg>
        </button>
        <button
          className="nav-fab"
          onClick={() => {
            setFollow(false);
            setOverview((n) => n + 1);
          }}
          aria-label="Show the whole route"
          title="Route overview"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <circle cx="6" cy="18" r="2.2" />
            <path d="M8 17c6-1 2-7 8-8" />
            <path d="M18 3c-1.7 0-3 1.3-3 3 0 2.2 3 5 3 5s3-2.8 3-5c0-1.7-1.3-3-3-3Z" />
          </svg>
        </button>
      </div>

      <div className="nav-floor" style={{ bottom: inset.bottom + 12 }}>
        {mph !== null && (
          <div className="nav-speed" aria-label={`${mph} miles per hour`}>
            <strong>{mph}</strong>
            <span>mph</span>
          </div>
        )}
        {!follow && here && (
          <button className="nav-recenter" onClick={() => setFollow(true)}>
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden>
              <path d="M12 3 19 20 12 16 5 20Z" fill="currentColor" />
            </svg>
            Re-center
          </button>
        )}
      </div>

      <div className="nav-bottom" ref={setBottomEl}>
        {undo && (
          <div className="undo-toast" role="status">
            <span>{undo.label}</span>
            <button className="undo-btn" onClick={onUndo}>Undo</button>
          </div>
        )}
        <div className="nav-trip">
          <button className="nav-exit" onClick={onExit} aria-label="Exit navigation">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
          <div className="nav-eta">
            {arrived ? (
              <strong>Arrived</strong>
            ) : (
              <strong>{remainingS !== null ? `${Math.max(1, Math.round(remainingS / 60))} min` : '—'}</strong>
            )}
            <span>
              {remainingM !== null && !arrived && <>{formatDistance(remainingM)} · </>}
              {remainingS !== null && !arrived ? formatClock(Date.now() + remainingS * 1000) : `Stop ${target.stopNumber}`}
              {after.length > 0 && <> · {after.length} more</>}
            </span>
          </div>
          <a className="nav-ext" href={links.google} target="_blank" rel="noreferrer" title="Open this stop in Google Maps" aria-label="Open in Google Maps">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M14 4h6v6 M20 4l-9 9 M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
            </svg>
          </a>
        </div>

        <div className="nav-stop">
          <div className="nav-stop-info">
            {businessName && <span className="nav-business">🏢 {businessName}</span>}
            <strong>
              {house && <span className="nav-house">{house}</span>} {street}
            </strong>
            <span className="muted small">
              SID <b className="text">{target.stop.shelfId ?? '—'}</b> · {pkgs} pkg{pkgs === 1 ? '' : 's'}
              {sideText && <> · <b className="text">{sideText.toUpperCase()}</b> side</>}
            </span>
          </div>
          {arrived && !failOpen && (
            <button className="button fail-btn nav-fail" onClick={() => setFailOpen(true)}>
              Not delivered…
            </button>
          )}
          <button className={`button done-btn nav-done${arrived ? ' big' : ''}`} onClick={onDelivered}>
            Delivered ✓
          </button>
        </div>
        {failOpen && (
          <AttemptPicker
            onPick={(reason) => {
              setFailOpen(false);
              onNotDelivered(reason);
            }}
            onCancel={() => setFailOpen(false)}
          />
        )}
        {target.stop.customerNotes && (arrived || stage === 'arriving') && (
          <div className="side-bar notes-bar">
            <span aria-hidden>✎</span> {target.stop.customerNotes}
          </div>
        )}
      </div>
    </section>
  );
}
