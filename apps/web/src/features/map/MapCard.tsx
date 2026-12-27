import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type TouchEvent } from 'react';
import { skipToken } from '@reduxjs/toolkit/query';
import { useLazyRoadMatrixQuery, useRoadPathQuery } from '../../store/api';
import { useAppDispatch, useAppSelector } from '../../store';
import { currentStopSet, defaultSettings, groupOrderSet, orderModeSet, priorityFirstSet, routeOptimized, settingsChanged, stopKindSet, stopUpdated, type StopKindFilter } from '../../store/routeSlice';
import { attemptLabel, distanceMeters, isPriorityStop, pickupWindowOf, roadDistance, shelfGroup, sideOfArrival, sortShelfGroups, planningStart, simulateRoute, timeLimits, timeToday, type AttemptReason, type RightSideMode, type TimeRules } from '@easy-ground/core';
import { formatClock, formatHhmm, formatWindow } from '../time';
import { buildMapModel, drivePoint, GOOGLE_MAPS_MAX_STOPS, houseNumberOf, isStopKind, locationWarning, sameAddressStops, multiStopGoogleLink, navigationLinks } from './mapModel';
import { DriverSettingsPanel } from './DriverSettingsPanel';
import { useDrivewayAlerts } from './useDrivewayAlerts';
import { useBusinessNames } from './useBusinessNames';
import { computeOptimizedOrder, miles, optimizationPoints } from './useOptimize';
import { useDriverLocation, type LocationStatus } from './useDriverLocation';
import { useResolvedTheme } from '../theme';
import { NavigationScreen } from '../nav/NavigationScreen';
import { AttemptPicker } from '../AttemptPicker';

export { houseNumberOf } from './mapModel';

/** Within this distance of the stop's entry, the driver has arrived. */
const ARRIVED_M = 40;

/** 4,000 s → "1 h 7 min"; 600 s → "10 min". */
export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
}

const LOCATION_MESSAGE: Partial<Record<LocationStatus, string>> = {
  locating: 'Finding your location…',
  denied: 'Location permission is off. Allow it for this site in your browser settings.',
  unavailable: 'Could not get your location. Check that Location Services are on.',
  insecure: 'Your location needs a secure connection (HTTPS). It works on this computer via localhost; on the phone the app must be served over HTTPS.',
};

/** Show "house on the right/left" only when coming from this close (see `near`). */
const SIDE_HINT_MAX_M = 400;

/** The kinds of stop the map can show on their own, as listed in the top bar's filter. */
const KINDS: { kind: StopKindFilter; label: string; note: string }[] = [
  { kind: 'business', label: 'Businesses', note: 'businesses' },
  { kind: 'residential', label: 'Residential', note: 'homes' },
  { kind: 'pickup', label: 'Pickups', note: 'pickups' },
];
/** A stop in one of the chosen SID groups; businesses never count, they have their own filter. */
const inSidGroup = (d: Parameters<typeof isPriorityStop>[0] & { shelfId?: string | null }, groups: string[]) =>
  !isPriorityStop(d) && groups.includes(shelfGroup(d.shelfId) ?? '');
/** Filter values for a kind ("kind:pickup"), apart from SID groups ("1", "FL"). */
const KIND_PREFIX = 'kind:';

// Leaflet is only loaded once there is something to show.
const RouteMap = lazy(() => import('./RouteMap'));

/**
 * The route screen: the map fills the screen and everything else floats over it. A slim bar
 * on top (stops left, SID group, my location) and a sheet at the bottom with the current
 * stop and its buttons; pull the sheet up for the order, route notes and settings, or down
 * to leave only the map.
 */
export function MapCard({ navigateTo = null, onNavigateStarted }: { navigateTo?: number | null; onNavigateStarted?: () => void } = {}) {
  const dispatch = useAppDispatch();
  const { drafts, geo, currentStopNumber, orderMode, optimized, priorityFirst, groupOrder, stopKind, optimizeRequest, settings } = useAppSelector((s) => s.route);
  const order = orderMode === 'optimized' ? optimized?.order : null;
  const location = useDriverLocation();
  const me = location.status === 'on' ? location.position : null;
  const [focusMe, setFocusMe] = useState(0);
  const isLight = useResolvedTheme() === 'light';
  const [sheet, setSheet] = useState<'hidden' | 'stop' | 'open'>('stop');
  const sheetOpen = sheet === 'open';
  // Map only: the sheet shrinks to one line so the whole route can be seen.
  const mapOnly = sheet === 'hidden';
  // In-app turn-by-turn navigation to the current stop (full screen over the map).
  const [navigating, setNavigating] = useState(false);
  // "Delivered" by mistake (a bump, a wrong tap) can be taken back for a few seconds.
  // "Not delivered" too: the toast says which.
  const [undo, setUndo] = useState<{ stopNumbers: number[]; label: string } | null>(null);
  // The "why not delivered" choices, open under the current stop.
  const [failOpen, setFailOpen] = useState(false);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 6000);
    return () => window.clearTimeout(timer);
  }, [undo]);
  // Drag the sheet's handle up/down, one step per drag: map only, the stop, everything (a tap works too).
  const drag = useRef<{ y: number; moved: boolean } | null>(null);
  // Swipe the current stop left/right for the next/previous one.
  const swipe = useRef<{ x: number; y: number } | null>(null);
  // Online/offline: new addresses can't be located without a connection.
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  // Buzz once when the driver reaches a stop (phones that support it).
  const buzzedFor = useRef<number | null>(null);
  // Overlay sizes, so the map frames the stops in the part left visible.
  const [inset, setInset] = useState({ top: 0, bottom: 0 });
  // The overlay elements, kept in state so the observer follows them as they mount/unmount.
  const [topEl, setTopEl] = useState<HTMLElement | null>(null);
  const [sheetEl, setSheetEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const remeasure = () => {
      const next = { top: topEl ? topEl.getBoundingClientRect().bottom : 0, bottom: sheetEl?.offsetHeight ?? 0 };
      setInset((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
    };
    const observer = new ResizeObserver(remeasure);
    if (topEl) observer.observe(topEl);
    if (sheetEl) observer.observe(sheetEl);
    remeasure();
    return () => observer.disconnect();
  }, [topEl, sheetEl]);
  const [fetchMatrix, matrix] = useLazyRoadMatrixQuery();
  // With SID groups (or businesses only) chosen, the route is only those stops: map, order, Prev/Next, links.
  // A SID group leaves businesses out: they have their own filter and are done separately.
  const modelFor = (groups: string[], kind: StopKindFilter | null) =>
    buildMapModel(
      drafts.filter((d) => (groups.length === 0 || inSidGroup(d, groups)) && (!kind || isStopKind(d, kind))),
      geo,
      currentStopNumber,
      order,
      settings.drivewayThresholdM,
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => modelFor(groupOrder, stopKind), [drafts, geo, currentStopNumber, order, settings.drivewayThresholdM, groupOrder, stopKind]);
  const alerts = useDrivewayAlerts(me, model, settings.voiceAlerts);
  const businessNames = useBusinessNames(model);
  // Asked to drive to a stop (from the Stops list): show the whole route if a SID group or
  // kind filter hides it, then navigate to it.
  useEffect(() => {
    if (navigateTo === null) return;
    if (!model.sequence.some((m) => m.stopNumber === navigateTo)) {
      dispatch(groupOrderSet([]));
      dispatch(stopKindSet(null));
    }
    if (location.status !== 'on') location.start();
    setNavigating(true);
    onNavigateStarted?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigateTo]);
  // Nothing left to drive to: navigation ends.
  const hasCurrent = model.current !== null;
  // The reasons belong to one stop: close them when the stop changes.
  useEffect(() => setFailOpen(false), [model.current?.stopNumber]);
  useEffect(() => {
    if (!hasCurrent) setNavigating(false);
  }, [hasCurrent]);

  // Road geometry for the whole pending sequence: it only changes when the order or the
  // set of pending stops changes (not on every GPS update or stop selection). RTK Query
  // keys the cache by these values, so equal point lists never refetch.
  const roadPoints = useMemo(
    () =>
      model.sequence.map((m) => {
        const p = drivePoint(m);
        return { lat: Number(p.lat.toFixed(5)), lng: Number(p.lng.toFixed(5)) };
      }),
    [model.sequence],
  );
  const road = useRoadPathQuery(roadPoints.length >= 2 ? { points: roadPoints } : skipToken);
  // currentData: only the result for these exact points (data would show the previous route while loading).
  const roadPath = road.currentData?.path ?? null;

  // Another card (leftover packages) asks for a fresh optimization once its stops are on the map.
  const optimizeRef = useRef<() => void>(() => {});
  const lastRequest = useRef(optimizeRequest);
  useEffect(() => {
    if (optimizeRequest === lastRequest.current) return;
    lastRequest.current = optimizeRequest;
    optimizeRef.current();
  }, [optimizeRequest]);

  // SID groups among all pending stops (not only the chosen ones), for the chips.
  const allPending = drafts.filter((d) => !d.completed);
  // Chosen groups stay listed when finished, so they can be unselected.
  const groupsOnMap = sortShelfGroups([
    ...allPending.filter((d) => !isPriorityStop(d)).map((d) => shelfGroup(d.shelfId)).filter((g): g is string => g !== null),
    ...groupOrder,
  ]);
  const groupCount = (g: string) => allPending.filter((d) => inSidGroup(d, [g])).length;
  const kindCount = (kind: StopKindFilter) => allPending.filter((d) => isStopKind(d, kind)).length;
  const kindsOnMap = KINDS.filter((k) => kindCount(k.kind) > 0 || stopKind === k.kind);

  if (model.markers.length === 0 && groupOrder.length === 0 && !stopKind) return null;

  const current = model.current;
  const pendingOnMap = model.sequence;
  const index = current ? pendingOnMap.findIndex((m) => m.stopNumber === current.stopNumber) : -1;
  const go = (delta: number) => {
    const next = pendingOnMap[index + delta];
    if (next) dispatch(currentStopSet(next.stopNumber));
  };
  const priorityOnMap = model.sequence.filter((m) => isPriorityStop(m.stop)).length;
  // Business deliveries close at a set time and pickups have a window: estimate when the
  // route reaches each one, from now, with road drive times plus time spent at each stop.
  const rules: TimeRules = {
    businessCloseAt: settings.businessCloseAt ?? '16:00',
    pickupWindow: settings.pickupWindow ?? defaultSettings.pickupWindow,
  };
  // Plan from now during the work day; outside it, from the day's start (today or tomorrow),
  // so a route checked at night still puts pickups in their afternoon window.
  const dayEnd = [rules.businessCloseAt, rules.pickupWindow.to].sort().at(-1)!;
  const planFrom = (now: Date) => planningStart(now, settings.routeStart ?? '08:30', dayEnd);
  const nowDate = planFrom(new Date());
  const planningAhead = nowDate.getTime() - Date.now() > 60_000;
  const closeAt = timeToday(rules.businessCloseAt, nowDate);
  const pickupsOnMap = pendingOnMap.filter((m) => m.stop.stopType === 'pickup');
  const legs = road.currentData?.legs_duration_s;
  const timeCheck =
    legs && legs.length === pendingOnMap.length - 1 && (priorityOnMap > 0 || pickupsOnMap.length > 0)
      ? simulateRoute(pendingOnMap.map((m) => timeLimits(m.stop, rules, nowDate)), [0, ...legs], nowDate.getTime(), settings.stopMinutes ?? 2)
      : null;
  const arrivalOf = (n: number) => timeCheck?.arrivals[pendingOnMap.findIndex((m) => m.stopNumber === n)];
  const lastBusiness = pendingOnMap.filter((m) => isPriorityStop(m.stop)).at(-1);
  const pickupTimes = pickupsOnMap.map((m) => arrivalOf(m.stopNumber)!).filter((t) => t !== undefined);
  const lateLabel = (n: number) => {
    const m = pendingOnMap.find((x) => x.stopNumber === n)!;
    return m.stop.stopType === 'pickup' ? `#${n} (pickup ${formatWindow(pickupWindowOf(m.stop, rules))})` : `#${n} (business)`;
  };
  // Plan pickups with this route's real average speed (traffic, residential streets).
  const speedMps = road.currentData && road.currentData.duration_s > 0 ? road.currentData.distance_m / road.currentData.duration_s : undefined;
  const timing = { rules, now: nowDate, stopMinutes: settings.stopMinutes ?? 2, speedMps };
  // Road distances between nearby stops come from the server (cached there and here);
  // without them (no key, offline) the optimizer falls back to straight lines.
  const optimize = async (withPriority = priorityFirst, rightSide: RightSideMode = settings.rightSide, groups: string[] = groupOrder, kind: StopKindFilter | null = stopKind) => {
    const from = me ? { latitude: me.lat, longitude: me.lng } : null;
    // A new choice of groups changes which stops are in the route: build that route now.
    const target = groups === groupOrder && kind === stopKind ? model : modelFor(groups, kind);
    const points = optimizationPoints(target, from);
    if (!points) return;
    let distance;
    try {
      const { pairs } = await fetchMatrix({ points }, true).unwrap();
      distance = roadDistance(points.map((p) => ({ latitude: p.lat, longitude: p.lng })), pairs);
    } catch {
      distance = undefined;
    }
    const result = computeOptimizedOrder(target, from, withPriority, distance, rightSide, { ...timing, now: planFrom(new Date()) }, groups);
    if (result) dispatch(routeOptimized(result));
  };
  optimizeRef.current = () => void optimize();
  const optimizing = matrix.isFetching;
  // Two ways to optimize: businesses first, or just the shortest route. Only a mix of
  // businesses and other stops makes them different.
  const canPrioritize = priorityOnMap > 0 && priorityOnMap < pendingOnMap.length;
  const chooseOptimized = (withPriority: boolean) => {
    // The order at hand is already this mode's: just show it.
    if (optimized && withPriority === priorityFirst) {
      dispatch(orderModeSet('optimized'));
      return;
    }
    dispatch(priorityFirstSet(withPriority));
    optimize(withPriority);
  };
  // SID groups with stops left ("1", "2", "FL"…): the driver can pick which to do first.
  const groupLabel = (g: string) => (g === 'FL' ? 'FL' : `${g}…`);
  // One SID group at a time ("" = all stops), or one kind of stop; applies right away, it's an explicit choice.
  const selectGroup = (value: string) => {
    if (value.startsWith(KIND_PREFIX)) {
      const kind = value.slice(KIND_PREFIX.length) as StopKindFilter;
      dispatch(stopKindSet(kind));
      optimize(priorityFirst, settings.rightSide, [], kind);
      return;
    }
    const next = value ? value.split(',') : [];
    dispatch(groupOrderSet(next));
    optimize(priorityFirst, settings.rightSide, next, null);
  };
  const setRightSide = (mode: RightSideMode) => {
    dispatch(settingsChanged({ rightSide: mode }));
    if (optimized) optimize(priorityFirst, mode);
  };
  const locateMe = () => {
    if (location.status === 'on') setFocusMe((n) => n + 1);
    else location.start();
  };
  // SID is not unique: when another pending stop shares it, the house number tells them apart.
  const house = current ? houseNumberOf(current.stop.addressRaw) : null;
  const street = current && house ? current.stop.addressRaw.trimStart().slice(house.length) : current?.stop.addressRaw;
  const sameSid = current?.stop.shelfId
    ? drafts.filter((d) => !d.completed && d.stopNumber !== current.stopNumber && d.shelfId === current.stop.shelfId)
    : [];
  const saved = optimized ? optimized.baselineM - optimized.distanceM : 0;
  // Side of the house on arrival: coming from the driver's position, else the previous stop.
  const prev = me ?? (index > 0 ? drivePoint(pendingOnMap[index - 1]) : null);
  const entry = current ? drivePoint(current) : null;
  // From far away the straight line says little about the street the truck arrives on.
  const near = prev && entry && distanceMeters({ latitude: prev.lat, longitude: prev.lng }, { latitude: entry.lat, longitude: entry.lng }) <= SIDE_HINT_MAX_M;
  const arrivalSide =
    current?.entry && current.geo.status !== 'review' && entry && prev && near && !current.driveway?.isPrivate
      ? sideOfArrival({ latitude: prev.lat, longitude: prev.lng }, { latitude: entry.lat, longitude: entry.lng }, { latitude: current.lat, longitude: current.lng })
      : null;
  // The point may not be the house: say so instead of which side it's on.
  const warning = current ? locationWarning(current) : null;
  const links = entry ? navigationLinks(entry.lat, entry.lng) : null;
  // The next stops (current first) in one Google Maps route, in this app's order.
  const ahead = index >= 0 ? pendingOnMap.slice(index) : [];
  const routeLink = ahead.length > 1 ? multiStopGoogleLink(ahead.map(drivePoint)) : null;
  const routeLinkCount = Math.min(ahead.length, GOOGLE_MAPS_MAX_STOPS);
  const measure = optimized?.metric === 'road' ? 'by road' : 'straight-line';

  const where = current ? (house ? `${house} ${street?.trim() ?? ''}` : `#${current.stopNumber}`) : '';
  const markDelivered = (alsoHere: number[] = []) => {
    if (!current) return;
    const numbers = [current.stopNumber, ...alsoHere];
    for (const n of numbers) dispatch(stopUpdated({ stopNumber: n, changes: { completed: true, attempt: null } }));
    setFailOpen(false);
    setUndo({ stopNumbers: numbers, label: `Delivered ${numbers.length > 1 ? `${numbers.length} stops at ${where}` : where}` });
  };
  // Went there but couldn't deliver: finished for today, the package goes back.
  const markNotDelivered = (reason: AttemptReason) => {
    if (!current) return;
    dispatch(stopUpdated({ stopNumber: current.stopNumber, changes: { completed: true, attempt: { reason, at: new Date().toISOString() } } }));
    setFailOpen(false);
    setUndo({ stopNumbers: [current.stopNumber], label: `Not delivered (${attemptLabel(reason)}) ${where}` });
  };
  const undoDelivered = () => {
    if (!undo) return;
    for (const n of undo.stopNumbers) dispatch(stopUpdated({ stopNumber: n, changes: { completed: false, attempt: null } }));
    dispatch(currentStopSet(undo.stopNumbers[0]));
    setUndo(null);
  };
  // Other stops at this same address (apartments): delivered together if the driver wants.
  const hereToo = current ? sameAddressStops(current.stop, drafts) : [];
  // The next stops' SIDs, to pull from the shelves before walking back to the truck.
  const upcoming = index >= 0 ? pendingOnMap.slice(index + 1, index + 6) : [];
  // Arrived: the driver's GPS is right at the stop's entry.
  const arrived =
    !!me && !!entry && distanceMeters({ latitude: me.lat, longitude: me.lng }, { latitude: entry.lat, longitude: entry.lng }) <= ARRIVED_M;
  if (arrived && current && buzzedFor.current !== current.stopNumber) {
    buzzedFor.current = current.stopNumber;
    navigator.vibrate?.(150);
  }
  // Progress of the whole route and when it should end (road time + time at each stop).
  const doneCount = drafts.filter((d) => d.completed).length;
  const failedCount = drafts.filter((d) => d.completed && d.attempt).length;
  const finishAt = road.currentData
    ? nowDate.getTime() + (road.currentData.duration_s + pendingOnMap.length * (settings.stopMinutes ?? 2) * 60) * 1000
    : null;
  const onHandleDown = (e: PointerEvent) => {
    drag.current = { y: e.clientY, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onHandleMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dy = e.clientY - d.y;
    if (d.moved || Math.abs(dy) < 30) return;
    d.moved = true;
    setSheet((s) => (dy < 0 ? (s === 'hidden' ? 'stop' : 'open') : s === 'open' ? 'stop' : 'hidden'));
  };
  const onHandleUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) setSheet((s) => (s === 'stop' ? 'open' : 'stop'));
  };
  const onStopTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    swipe.current = { x: t.clientX, y: t.clientY };
  };
  const onStopTouchEnd = (e: TouchEvent) => {
    const start = swipe.current;
    swipe.current = null;
    const t = e.changedTouches[0];
    if (!start) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    // A clear sideways swipe only, so scrolling the sheet doesn't change the stop.
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
  };
  const kindInfo = KINDS.find((k) => k.kind === stopKind);
  const sidLabel = kindInfo ? kindInfo.label : `SID ${groupOrder.map(groupLabel).join(', ')}`;
  const nextGroup = (groupOrder.length > 0 || !!stopKind) && allPending.length > 0;

  const startNavigation = () => {
    if (location.status !== 'on') location.start();
    setNavigating(true);
  };
  if (navigating && current) {
    return (
      <NavigationScreen
        target={current}
        businessName={businessNames[current.stopNumber] ?? null}
        after={pendingOnMap.slice(index + 1)}
        me={me}
        locationStatus={location.status}
        onStartLocation={location.start}
        voice={settings.voiceAlerts}
        drivewayMessage={alerts.message}
        onExit={() => setNavigating(false)}
        onDelivered={() => markDelivered()}
        onNotDelivered={markNotDelivered}
        undo={undo}
        onUndo={undoDelivered}
      />
    );
  }

  return (
    <section className="map-screen" style={{ '--sheet-h': `${inset.bottom}px` } as CSSProperties}>
      <Suspense fallback={<div className="route-map placeholder">Loading map…</div>}>
        <RouteMap model={model} onSelect={(n) => dispatch(currentStopSet(n))} me={me} focusMe={focusMe} roadPath={roadPath} inset={sheetOpen ? { ...inset, bottom: 0 } : inset} overview={mapOnly} />
      </Suspense>

      {/* Top bar: how much is left, which SID group, and the driver's position. */}
      <div className="map-top" ref={setTopEl}>
        <div className="map-top-bar">
          <span className="pill pill-count" title={`${doneCount} of ${drafts.length} done`}>
            <strong>{pendingOnMap.length}</strong>
            <span className="pill-sub">left</span>
            {finishAt !== null && (
              // Short on purpose ("≈4:43"): the bar must fit a phone; the full time is in the tooltip.
              <span className="muted pill-eta" title={`Done ≈ ${formatClock(finishAt)}`}>≈{formatClock(finishAt).replace(/\s?[AP]M$/i, '')}</span>
            )}
          </span>
          {(groupsOnMap.length > 1 || kindsOnMap.length > 0) && (
            <label className="pill pill-select">
              <span className="muted">SID</span>
              <select
                value={stopKind ? KIND_PREFIX + stopKind : groupOrder.length === 1 ? groupOrder[0] : groupOrder.length > 1 ? groupOrder.join(',') : ''}
                disabled={optimizing}
                onChange={(e) => selectGroup(e.target.value)}
                aria-label="Only this SID group or kind of stop"
              >
                <option value="">All ({allPending.length})</option>
                {kindsOnMap.map((k) => (
                  <option key={k.kind} value={KIND_PREFIX + k.kind}>
                    {k.label} ({kindCount(k.kind)})
                  </option>
                ))}
                {/* A combination chosen in an earlier version stays shown until changed. */}
                {groupOrder.length > 1 && <option value={groupOrder.join(',')}>{groupOrder.map(groupLabel).join(' + ')}</option>}
                {groupsOnMap.map((g) => (
                  <option key={g} value={g}>
                    {groupLabel(g)} ({groupCount(g)})
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            className="pill pill-btn push-right"
            // Flips what's on screen now; Driving settings has Auto to follow the sun again.
            onClick={() => dispatch(settingsChanged({ theme: isLight ? 'dark' : 'light' }))}
            aria-label={isLight ? 'Dark screen' : 'Light screen for sun'}
            title={isLight ? 'Dark screen' : 'Light screen for sun'}
          >
            {isLight ? '☾' : '☀'}
          </button>
          <button
            className={`pill pill-btn${location.status === 'on' ? ' located-btn' : ''}`}
            onClick={locateMe}
            disabled={location.status === 'locating' || location.status === 'insecure'}
            aria-label={location.status === 'on' ? 'Center on me' : 'Show my location'}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden fill={location.status === 'on' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
              <path d="M3 11 21 3l-8 18-2-8-8-2Z" />
            </svg>
          </button>
        </div>
        {LOCATION_MESSAGE[location.status] && (
          <p className={`pill pill-note small ${location.status === 'locating' ? 'muted' : 'amber-text'}`}>{LOCATION_MESSAGE[location.status]}</p>
        )}
        {alerts.message && <p className="pill pill-note small amber-text alert-note">{alerts.message}</p>}
        {model.unlocated > 0 && (
          <p className="pill pill-note small amber-text">
            {model.unlocated} stop{model.unlocated === 1 ? '' : 's'} not on the map — check {model.unlocated === 1 ? 'it' : 'them'} in Stops.
          </p>
        )}
        {!online && <p className="pill pill-note small amber-text">Offline — new addresses won't be located until you're back online.</p>}
      </div>

      {/* Bottom sheet: the current stop, always in view; pulled up, the rest of the route. */}
      <div className={`sheet${sheetOpen ? ' open' : ''}${arrived ? ' arrived' : ''}`} ref={setSheetEl}>
        <div
          className="route-progress"
          role="progressbar"
          aria-label={`${doneCount} of ${drafts.length} stops done`}
          aria-valuenow={doneCount}
          aria-valuemax={drafts.length}
        >
          <span style={{ width: `${drafts.length ? (doneCount / drafts.length) * 100 : 0}%` }} />
        </div>
        <button
          className="sheet-handle"
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={() => (drag.current = null)}
          aria-expanded={!mapOnly && sheetOpen}
          aria-label={mapOnly ? 'Show the current stop' : sheetOpen ? 'Show less' : 'Show more: order, notes and settings'}
        >
          <span className="grip" aria-hidden />
          {mapOnly && current && (
            <span className="mini-stop">
              <strong>#{current.stopNumber}</strong> {current.stop.addressRaw}
              {current.stop.addressLine2 && <> · {current.stop.addressLine2}</>}
            </span>
          )}
          <span className="handle-label">
            {doneCount}/{drafts.length} done{failedCount > 0 && <> ({failedCount} not delivered)</>} · {mapOnly ? 'Show stop ▴' : sheetOpen ? 'Less ▾' : 'More ▴'}
          </span>
        </button>
        {!mapOnly && (
          <button className="sheet-hide" onClick={() => setSheet('hidden')} aria-label="Hide this panel, show only the map">
            Map ▾
          </button>
        )}
        {undo && (
          <div className="undo-toast" role="status">
            <span>{undo.label}</span>
            <button className="undo-btn" onClick={undoDelivered}>Undo</button>
          </div>
        )}
        <div className="sheet-body" hidden={mapOnly}>
          {current ? (
            <div className="current-stop" onTouchStart={onStopTouchStart} onTouchEnd={onStopTouchEnd}>
              {businessNames[current.stopNumber] && (
                <div className="business-name">
                  <span aria-hidden>🏢</span> {businessNames[current.stopNumber]}
                </div>
              )}
              {/* The street, big; the house number is in its own box below, not repeated here. */}
              <div className="current-addr">
                <strong>{house ? street?.trim() : current.stop.addressRaw}</strong>
                {current.stop.addressLine2 && <span className="addr2"> · {current.stop.addressLine2}</span>}
              </div>
              <div className="meta current-meta">
                <span className="gc-tag">GC #{current.stopNumber}</span>
                {current.stop.customerName && current.stop.customerName.toUpperCase() !== businessNames[current.stopNumber]?.toUpperCase() && (
                  <span>{current.stop.customerName}</span>
                )}
                {current.stop.stopType === 'pickup' && (
                  <span className="tag pickup">
                    Pickup {formatWindow(pickupWindowOf(current.stop, rules))}
                    {arrivalOf(current.stopNumber) !== undefined && <> · ≈ {formatClock(arrivalOf(current.stopNumber)!)}</>}
                  </span>
                )}
              </div>
              {warning && (
                <div className="side-bar warning-bar" role="status">
                  ⚠ {warning.title} · {warning.detail}
                </div>
              )}
              {arrived && <div className="side-bar arrived-bar">● You're here</div>}
              {current.stop.customerNotes && (
                <div className="side-bar notes-bar">
                  <span aria-hidden>✎</span> {current.stop.customerNotes}
                </div>
              )}
              {current.driveway?.isPrivate ? (
                <div className="side-bar driveway-bar" title="Navigation goes to the road entry">
                  ⚠ Private driveway · {Math.round(current.driveway.distanceM)} m
                </div>
              ) : arrivalSide ? (
                <div className={`side-bar side-${arrivalSide}`}>{arrivalSide === 'right' ? 'House on the RIGHT ▶' : '◀ House on the LEFT'}</div>
              ) : null}
              {/* What the driver needs from the truck, readable at a glance from the seat. */}
              {/* In the order they're used: SID at the shelf, house # at the door, how many boxes. */}
              <div className="load-facts">
                <div className={`fact sid-fact${sameSid.length > 0 ? ' shared-sid' : ''}`}>
                  <strong>{current.stop.shelfId ?? '—'}</strong>
                  <span>SID</span>
                </div>
                {house && (
                  <div className="fact house-fact">
                    <strong>{house}</strong>
                    <span>House</span>
                  </div>
                )}
                <div className={`fact pkg-fact${current.stop.packageCount > 1 ? ' multi' : ''}`}>
                  <strong>{current.stop.packageCount}</strong>
                  <span>{current.stop.packageCount === 1 ? 'pkg' : 'pkgs'}</span>
                </div>
              </div>
              {sameSid.length > 0 && (
                <p className="small amber-text sid-note">
                  SID {current.stop.shelfId} is also on{' '}
                  {sameSid.map((d) => `#${d.stopNumber} (${houseNumberOf(d.addressRaw) ?? d.addressRaw})`).join(', ')} — match the house number.
                </p>
              )}
              <div className="row stop-actions">
                <button className="button primary" onClick={startNavigation}>
                  Navigate
                </button>
                <a className="button" href={links!.google} target="_blank" rel="noreferrer">
                  Google
                </a>
                <button className="button done-btn" onClick={() => markDelivered()}>
                  Delivered ✓
                </button>
              </div>
              {failOpen ? (
                <AttemptPicker onPick={markNotDelivered} onCancel={() => setFailOpen(false)} />
              ) : (
                <button className="button fail-btn fail-toggle" onClick={() => setFailOpen(true)}>
                  Not delivered…
                </button>
              )}
              {hereToo.length > 0 && (
                <div className="here-too">
                  <span className="small">
                    {hereToo.length + 1} stops at this address:{' '}
                    {[current.stop, ...hereToo].map((d) => (d.addressLine2 ? `${d.addressLine2}` : `#${d.stopNumber}`)).join(', ')}
                  </span>
                  <button className="button small-btn done-btn" onClick={() => markDelivered(hereToo.map((d) => d.stopNumber))}>
                    All {hereToo.length + 1} delivered
                  </button>
                </div>
              )}
              {upcoming.length > 0 && (
                <div className="upcoming" aria-label="Next SIDs to pull">
                  <span className="upcoming-label">Next</span>
                  {upcoming.map((m) => (
                    <button key={m.stopNumber} className="upcoming-chip" onClick={() => dispatch(currentStopSet(m.stopNumber))}>
                      <strong>{m.stop.shelfId ?? '—'}</strong>
                      <span>{houseNumberOf(m.stop.addressRaw) ?? `#${m.stopNumber}`}</span>
                    </button>
                  ))}
                </div>
              )}
              {/* Delivered already moves on; stepping is for looking ahead (or swipe the stop). */}
              <div className="stepper-mini">
                <button className="step-btn" disabled={index <= 0} onClick={() => go(-1)} aria-label="Previous stop">‹</button>
                <span className="muted small">Stop {index + 1} of {pendingOnMap.length}</span>
                <button className="step-btn" disabled={index >= pendingOnMap.length - 1} onClick={() => go(1)} aria-label="Next stop">›</button>
              </div>
            </div>
          ) : nextGroup ? (
            <div className="group-done">
              <p className="good small">{sidLabel} done. Pick the next SID group at the top, or</p>
              <button className="button primary" onClick={() => { dispatch(groupOrderSet([])); optimize(priorityFirst, settings.rightSide, [], null); }}>
                Show the other {allPending.length} stops
              </button>
            </div>
          ) : (
            <p className="good small">All stops on the map are done.</p>
          )}

          {sheetOpen && (
            <div className="sheet-more">
              {routeLink && (
                <a className="button ghost full-btn" href={routeLink} target="_blank" rel="noreferrer">
                  Next {routeLinkCount} stops in Google Maps
                  {ahead.length > routeLinkCount && <span className="muted"> · of {ahead.length}</span>}
                </a>
              )}
              {pendingOnMap.length > 2 && (
                <div className="order-bar">
                  <div className="segmented order-toggle" role="group" aria-label="Stop order">
                    <button className={orderMode === 'groundcloud' ? 'on' : ''} onClick={() => dispatch(orderModeSet('groundcloud'))}>
                      GC #
                    </button>
                    {canPrioritize ? (
                      <>
                        <button
                          className={orderMode === 'optimized' && priorityFirst ? 'on' : ''}
                          disabled={optimizing}
                          onClick={() => chooseOptimized(true)}
                        >
                          {optimizing && priorityFirst ? 'Optimizing…' : 'Businesses first'}
                        </button>
                        <button
                          className={orderMode === 'optimized' && !priorityFirst ? 'on' : ''}
                          disabled={optimizing}
                          onClick={() => chooseOptimized(false)}
                        >
                          {optimizing && !priorityFirst ? 'Optimizing…' : 'Shortest'}
                        </button>
                      </>
                    ) : (
                      <button
                        className={orderMode === 'optimized' ? 'on' : ''}
                        disabled={optimizing}
                        onClick={() => chooseOptimized(priorityFirst)}
                      >
                        {optimizing ? 'Optimizing…' : 'Optimized'}
                      </button>
                    )}
                  </div>
                  {optimized && (
                    <button className="button ghost small-btn" disabled={optimizing} onClick={() => optimize()} title="Re-optimize the stops left">
                      ↻ {me ? 'From here' : 'Again'}
                    </button>
                  )}
                  {canPrioritize && (
                    <p className="muted small order-hint">
                      {priorityFirst
                        ? `${priorityOnMap} business${priorityOnMap === 1 ? '' : 'es'} first — they close at ${formatHhmm(rules.businessCloseAt)}.`
                        : optimized && orderMode === 'groundcloud' && optimized.distanceM >= optimized.baselineM
                          ? "GroundCloud's order is already as short, so it stays."
                          : `No business priority, just the shortest route${pickupsOnMap.length > 0 ? ' (pickups keep their window)' : ''}.`}
                    </p>
                  )}
                </div>
              )}
      {/* Route details are long: folded into notes the driver opens when they want them. */}
      <details className="route-notes">
        <summary>
          <span>Notes</span>
          <span className="muted">
            {road.currentData && <> · {miles(road.currentData.distance_m)} mi · {formatDuration(road.currentData.duration_s)}</>}
          </span>
          {timeCheck && timeCheck.late.length > 0 && <span className="amber-text"> · {timeCheck.late.length} outside their time</span>}
        </summary>
        {planningAhead && (
          <p className="muted small order-note">
            Outside work hours: times are planned from <strong className="text">{formatClock(nowDate.getTime())}</strong>
            {nowDate.getDate() !== new Date().getDate() ? ' tomorrow' : ''} (route start, in Driving settings).
          </p>
        )}
      {optimized && (
        <p className="muted small order-note">
          {kindInfo && <>Only <strong className="text">{kindInfo.note}</strong>.{' '}</>}
          {(optimized.groupOrder?.length ?? 0) > 0 && (
            <>
              Only SID <strong className="text">{optimized.groupOrder!.map((g) => (g === 'FL' ? 'FL' : `${g}…`)).join(' + ')}</strong>.{' '}
            </>
          )}
          {(optimized.priorityCount ?? 0) > 0 ? (
            <>
              <strong className="text">{optimized.priorityCount} business{optimized.priorityCount === 1 ? '' : 'es'} first</strong>, then homes
              {(optimized.timedCount ?? 0) > 0 && <>, pickups in their windows</>}:{' '}
              ≈ <strong className="text">{miles(optimized.distanceM)} mi</strong> {measure}
              {optimized.startedFrom === 'location' ? ' from your location.' : ` from stop #${optimized.order[0]}.`}
            </>
          ) : (optimized.timedCount ?? 0) > 0 ? (
            <>
              <strong className="text">{optimized.timedCount} pickup{optimized.timedCount === 1 ? '' : 's'} placed in their windows</strong>:{' '}
              ≈ <strong className="text">{miles(optimized.distanceM)} mi</strong> {measure}
              {optimized.startedFrom === 'location' ? ' from your location.' : ` from stop #${optimized.order[0]}.`}
            </>
          ) : saved > 0 ? (
            <>
              Optimized ≈ <strong className="text">{miles(optimized.distanceM)} mi</strong> vs {miles(optimized.baselineM)} mi
              in GroundCloud order (<span className="good">−{miles(saved)} mi</span>, {measure} estimate)
              {optimized.startedFrom === 'location' ? ', starting from your location.' : `, starting from stop #${optimized.order[0]}.`}
            </>
          ) : (
            <>GroundCloud's order is already as short ({miles(optimized.baselineM)} mi {measure}). Keeping it.</>
          )}
          {optimized.leftArrivals !== undefined && (
            <span>
              {' '}Right side ({optimized.rightSide === 'strict' ? 'strict' : 'preferred'}):{' '}
              <strong className="text">{optimized.leftArrivals}</strong> house{optimized.leftArrivals === 1 ? '' : 's'} on the left
              {optimized.baselineLeftArrivals !== undefined && <> (GroundCloud order: {optimized.baselineLeftArrivals})</>}
              {(optimized.sideExtraM ?? 0) >= 50 ? <>, +{miles(optimized.sideExtraM!)} mi for it.</> : '.'}
            </span>
          )}
          {model.outsideOrder > 0 && (
            <span className="amber-text"> {model.outsideOrder} new stop{model.outsideOrder === 1 ? '' : 's'} at the end — re-optimize.</span>
          )}
        </p>
      )}

      <p className="muted small drive-summary">
        {road.currentData ? (
          <>
            Driving {pendingOnMap.length} stops: <strong className="text">{miles(road.currentData.distance_m)} mi</strong> ·{' '}
            <strong className="text">{formatDuration(road.currentData.duration_s)}</strong> on the road (no stop time).
            {timeCheck && (
              timeCheck.late.length > 0 ? (
                <span className="amber-text">
                  {' '}{timeCheck.late.length} stop{timeCheck.late.length === 1 ? '' : 's'} outside their time:{' '}
                  {timeCheck.late.slice(0, 5).map(lateLabel).join(', ')}{timeCheck.late.length > 5 ? '…' : ''}.
                  {orderMode !== 'optimized' ? ' Try the optimized order.' : !priorityFirst && priorityOnMap > 0 ? ' Try "Businesses first".' : ''}
                </span>
              ) : (
                <span>
                  {lastBusiness && closeAt !== null && (
                    <>
                      {' '}Last business ≈ <strong className="text">{formatClock(arrivalOf(lastBusiness.stopNumber)!)}</strong>, before the{' '}
                      {formatClock(closeAt)} close.
                    </>
                  )}
                  {pickupTimes.length > 0 && (
                    <>
                      {' '}Pickups ≈ <strong className="text">{formatClock(Math.min(...pickupTimes))}</strong>
                      {pickupTimes.length > 1 && <>–<strong className="text">{formatClock(Math.max(...pickupTimes))}</strong></>}, in their windows
                      {timeCheck.waitS >= 60 ? <> ({formatDuration(timeCheck.waitS)} waiting for them to open).</> : '.'}
                    </>
                  )}
                </span>
              )
            )}
          </>
        ) : road.isFetching ? (
          'Getting road directions…'
        ) : road.error ? (
          'Road directions unavailable — showing straight lines.'
        ) : null}
      </p>
      </details>

      <DriverSettingsPanel onVoiceEnabled={alerts.unlock} onRightSide={setRightSide} rightSideDisabled={optimizing} />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
