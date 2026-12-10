import { useEffect, useRef } from 'react';
import { LngLatBounds, Map as MapLibre, Marker, setWorkerUrl, type GeoJSONSource, type StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// The worker is a file of its own: bundling moves the library, so say where the worker is.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { Pt } from './navModel';

setWorkerUrl(workerUrl);

interface Props {
  me: Pt | null;
  /** Direction the arrow points (degrees from north). */
  heading: number;
  path: Pt[] | null;
  /** Index in `path` the driver has passed: the part before it is drawn faded. */
  doneIndex: number;
  dest: Pt;
  destLabel: string;
  follow: boolean;
  onUserPan: () => void;
  /** Pixels covered at the top (instruction banner) and bottom (trip panel). */
  inset: { top: number; bottom: number };
  /** Bumped by the overview button: frame the whole route again. */
  overview?: number;
  /** Driver's speed (m/s): faster zooms out a little, like the map apps. */
  speed?: number | null;
}

/** Vector tiles with 3D buildings, free and without a key (OpenFreeMap). */
const STYLE_LIGHT = 'https://tiles.openfreemap.org/styles/liberty';
const STYLE_DARK = 'https://tiles.openfreemap.org/styles/dark';
/** Camera tilt while following: the "behind the car" view. */
const PITCH = 55;

const ll = (p: Pt): [number, number] => [p[1], p[0]];
const line = (pts: Pt[] | null) => ({
  type: 'Feature' as const,
  properties: {},
  geometry: { type: 'LineString' as const, coordinates: pts && pts.length > 1 ? pts.map(ll) : [] },
});

const isLight = () => document.documentElement.dataset.theme === 'light';

const followZoom = (speed: number | null | undefined) => {
  const v = speed ?? 0;
  if (v > 22) return 15.8; // highway
  if (v > 13) return 16.4;
  return 17.2;
};

/** Route lines and (in the dark style) extruded buildings, added once the style is loaded. */
function addLayers(map: MapLibre) {
  const style = map.getStyle() as StyleSpecification;
  // The dark style is near black with dim roads: lift it to a night navigation palette,
  // roads clearly lighter than the ground, and raise its flat buildings.
  if (!style.layers.some((l) => l.type === 'fill-extrusion') && style.sources.openmaptiles) {
    const paint: Record<string, [string, string][]> = {
      background: [['background-color', '#1f2630']],
      road_area_pier: [['fill-color', '#1f2630']],
      highway_path: [['line-color', '#3a4452']],
      highway_minor: [['line-color', '#3b4552']],
      highway_major_casing: [['line-color', '#2a313b']],
      highway_major_inner: [['line-color', '#4d5868']],
      highway_motorway_casing: [['line-color', '#2a313b']],
      highway_motorway_inner: [['line-color', '#5f6b7c']],
      highway_name_other: [['text-color', '#aab3c0'], ['text-halo-color', '#1f2630']],
      highway_name_motorway: [['text-color', '#c3cad4']],
      building: [['fill-color', '#2b333e']],
    };
    for (const [id, props] of Object.entries(paint)) {
      if (!map.getLayer(id)) continue;
      for (const [prop, value] of props) map.setPaintProperty(id, prop as Parameters<MapLibre["setPaintProperty"]>[1], value);
    }
    map.addLayer({
      id: 'nav-buildings-3d',
      type: 'fill-extrusion',
      source: 'openmaptiles',
      'source-layer': 'building',
      minzoom: 15,
      paint: {
        'fill-extrusion-color': '#343d4a',
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.5,
      },
    });
  }
  // Buildings see-through, so they never hide the car or the route.
  if (map.getLayer('building-3d')) map.setPaintProperty('building-3d', 'fill-extrusion-opacity', 0.5);
  map.addSource('nav-behind', { type: 'geojson', data: line(null) });
  map.addSource('nav-ahead', { type: 'geojson', data: line(null) });
  const round = { 'line-cap': 'round', 'line-join': 'round' } as const;
  map.addLayer({ id: 'nav-behind', type: 'line', source: 'nav-behind', layout: round, paint: { 'line-color': '#9aa0a6', 'line-width': 9, 'line-opacity': 0.6 } });
  map.addLayer({ id: 'nav-ahead-casing', type: 'line', source: 'nav-ahead', layout: round, paint: { 'line-color': '#1967d2', 'line-width': 15 } });
  map.addLayer({ id: 'nav-ahead', type: 'line', source: 'nav-ahead', layout: round, paint: { 'line-color': '#4285f4', 'line-width': 10 } });
}

function puckElement() {
  const el = document.createElement('div');
  el.className = 'nav-puck';
  el.innerHTML = '<div class="nav-arrow"><svg viewBox="0 0 40 40" width="40" height="40"><path d="M20 4 33 34 20 27 7 34Z"/></svg></div>';
  return el;
}

function destElement(label: string) {
  const el = document.createElement('div');
  el.className = 'nav-dest-pin';
  const tag = document.createElement('span');
  tag.className = 'nav-dest-label';
  tag.textContent = label;
  el.appendChild(tag);
  el.insertAdjacentHTML(
    'beforeend',
    '<svg viewBox="0 0 24 32" width="30" height="40"><path d="M12 31s10-11.2 10-18.5A10 10 0 0 0 2 12.5C2 19.8 12 31 12 31Z"/><circle cx="12" cy="12.5" r="3.8" fill="#fff"/></svg>',
  );
  return el;
}

/**
 * The navigation map: tilted, turning with the driver ("heading up"), the car low on the
 * screen so the road ahead shows, like a phone navigation app. Dragging the map stops
 * following; the overview button shows the whole route flat and north up.
 */
export default function NavMap({ me, heading, path, doneIndex, dest, destLabel, follow, onUserPan, inset, overview = 0, speed }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibre | null>(null);
  const ready = useRef(false);
  const puck = useRef<Marker | null>(null);
  const pin = useRef<Marker | null>(null);
  const latest = useRef({ path, doneIndex });
  latest.current = { path, doneIndex };
  const onPan = useRef(onUserPan);
  onPan.current = onUserPan;

  const drawRoute = () => {
    const map = mapRef.current;
    if (!map || !ready.current) return;
    const { path: p, doneIndex: i } = latest.current;
    (map.getSource('nav-ahead') as GeoJSONSource | undefined)?.setData(line(p ? p.slice(Math.max(0, i)) : null));
    (map.getSource('nav-behind') as GeoJSONSource | undefined)?.setData(line(p && i > 0 ? p.slice(0, i + 1) : null));
  };

  // The map, once.
  useEffect(() => {
    if (!box.current) return;
    const start = me ?? dest;
    const map = new MapLibre({
      container: box.current,
      style: isLight() ? STYLE_LIGHT : STYLE_DARK,
      center: ll(start),
      zoom: followZoom(speed),
      pitch: PITCH,
      bearing: heading,
      maxPitch: 70,
      attributionControl: { compact: true },
    });
    mapRef.current = map;
    map.on('load', () => {
      addLayers(map);
      ready.current = true;
      drawRoute();
    });
    // A drag by the driver (not our own camera moves) stops following.
    map.on('dragstart', (e) => {
      if ((e as { originalEvent?: Event }).originalEvent) onPan.current();
    });
    const observer = new ResizeObserver(() => map.resize());
    observer.observe(box.current);
    return () => {
      observer.disconnect();
      ready.current = false;
      map.remove();
      mapRef.current = null;
      puck.current = null;
      pin.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The route line.
  useEffect(drawRoute, [path, doneIndex]);

  // The destination pin.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    pin.current?.remove();
    pin.current = new Marker({ element: destElement(destLabel), anchor: 'bottom' }).setLngLat(ll(dest)).addTo(map);
  }, [dest[0], dest[1], destLabel]);

  // The car: flat on the road, pointing where the driver goes.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!me) {
      puck.current?.remove();
      puck.current = null;
      return;
    }
    if (!puck.current) {
      puck.current = new Marker({ element: puckElement(), rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat(ll(me)).addTo(map);
    }
    puck.current.setLngLat(ll(me)).setRotation(heading);
  }, [me?.[0], me?.[1], heading]);

  // Following: behind the car, tilted, the map turned to the direction of travel and the
  // car about three quarters down the space the overlays leave.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !follow || !me) return;
    const h = map.getContainer().clientHeight;
    const visible = Math.max(100, h - inset.top - inset.bottom);
    map.easeTo({
      center: ll(me),
      bearing: heading,
      pitch: PITCH,
      zoom: followZoom(speed),
      padding: { top: inset.top + visible * 0.5, bottom: inset.bottom, left: 0, right: 0 },
      duration: 900,
      easing: (t) => t,
    });
  }, [me?.[0], me?.[1], heading, follow, inset.top, inset.bottom, speed]);

  // Overview: the whole route, flat and north up.
  const framed = useRef<{ path: Pt[]; overview: number } | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || follow || !path || path.length < 2) return;
    if (framed.current?.path === path && framed.current.overview === overview) return;
    framed.current = { path, overview };
    const bounds = new LngLatBounds();
    path.forEach((p) => bounds.extend(ll(p)));
    if (me) bounds.extend(ll(me));
    // The follow camera's padding stays on the map and would add to this one.
    map.stop();
    map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    map.fitBounds(bounds, {
      padding: { top: inset.top + 30, bottom: inset.bottom + 30, left: 40, right: 70 },
      bearing: 0,
      pitch: 0,
      maxZoom: 17,
      duration: 800,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, follow, overview]);

  return <div ref={box} className="nav-map" />;
}
