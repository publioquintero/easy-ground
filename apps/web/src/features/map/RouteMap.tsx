import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Circle, CircleMarker, MapContainer, Marker, Polyline, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import { distanceMeters, isPriorityStop } from '@easy-ground/core';
import type { DriverPosition } from './useDriverLocation';
import { houseNumberOf, type MapModel, type StopMarker } from './mapModel';

interface Props {
  model: MapModel;
  onSelect: (stopNumber: number) => void;
  me?: DriverPosition | null;
  /** Bump to fly the map to the driver's position. */
  focusMe?: number;
  /** Road geometry for the pending stops; straight dashed lines are drawn until it arrives. */
  roadPath?: [number, number][] | null;
  /** Pixels covered by overlays (top bar, bottom sheet): stops are framed in the space left. */
  inset?: { top: number; bottom: number };
  /** Map-only view: frame every stop, and don't chase the current one. */
  overview?: boolean;
}

const NO_INSET = { top: 0, bottom: 0 };

/** Reports the map's zoom level as the driver zooms. */
function ZoomWatch({ onZoom }: { onZoom: (zoom: number) => void }) {
  const map = useMapEvents({ zoomend: () => onZoom(map.getZoom()) });
  return null;
}

const meIcon = L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [22, 22], iconAnchor: [11, 11] });

/** Only frame the driver with the stops when they're in the area (not testing from home far away). */
const NEAR_ROUTE_M = 40_000;

const iconCache = new Map<string, L.DivIcon>();
/** Zoomed in this far, pins show the house number (tells neighbours apart) instead of the stop #. */
const HOUSE_LABEL_ZOOM = 17;

function pinIcon(marker: StopMarker, zoom: number): L.DivIcon {
  const priority = isPriorityStop(marker.stop) || marker.stop.stopType === 'pickup';
  const house = zoom >= HOUSE_LABEL_ZOOM ? houseNumberOf(marker.stop.addressRaw) : null;
  const label = house ?? String(marker.stopNumber);
  const key = `${marker.stopNumber}:${marker.state}:${priority}:${label}`;
  let icon = iconCache.get(key);
  if (!icon) {
    const size = marker.state === 'current' ? 40 : 30;
    icon = L.divIcon({
      className: '',
      // Businesses/pickups get a square pin so they stand out among homes.
      html: `<div class="pin pin-${marker.state}${priority ? ' pin-priority' : ''}${house ? ' pin-house' : ''}">${label}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
    iconCache.set(key, icon);
  }
  return icon;
}

/** Fit all stops once, then follow the current stop without fighting the driver's panning. */
function Camera({ model, me, focusMe, inset, overview }: { model: MapModel; me?: DriverPosition | null; focusMe?: number; inset: { top: number; bottom: number }; overview: boolean }) {
  const map = useMap();
  const insetRef = useRef(inset);
  insetRef.current = inset;
  const padding = () => ({
    paddingTopLeft: [36, insetRef.current.top + 24] as [number, number],
    paddingBottomRight: [36, insetRef.current.bottom + 24] as [number, number],
    maxZoom: 17,
    // No animation: the current stop is moved into view right after, from the final view.
    animate: false,
  });
  // Keep the current stop in the part of the map the overlays don't cover, with a generous
  // margin so it stays clear of the sheet's edge and the neighbouring pins.
  const currentRef = useRef(model.current);
  currentRef.current = model.current;
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const showCurrent = () => {
    const c = currentRef.current;
    if (!c || overviewRef.current) return;
    map.panInside([c.lat, c.lng], {
      paddingTopLeft: [60, insetRef.current.top + 60],
      paddingBottomRight: [60, insetRef.current.bottom + 90],
    });
  };
  const fittedFor = useRef<number>(-1);
  const meNearRoute =
    !!me && model.markers.some((m) => distanceMeters({ latitude: me.lat, longitude: me.lng }, { latitude: m.lat, longitude: m.lng }) < NEAR_ROUTE_M);
  useEffect(() => {
    const count = model.markers.length;
    if (count === 0 || fittedFor.current === count) return;
    const points: [number, number][] = model.markers.map((m) => [m.lat, m.lng]);
    if (me && meNearRoute) points.push([me.lat, me.lng]);
    const bounds = L.latLngBounds(points);
    // The map may mount before its container has its final size (lazy load, layout
    // changes): measure again before fitting, and once more after layout settles.
    const fit = () => {
      map.invalidateSize();
      map.fitBounds(bounds, padding());
      showCurrent();
    };
    fit();
    // Marked done only once the second fit ran (a re-run effect must not skip it).
    const timer = window.setTimeout(() => {
      fit();
      fittedFor.current = count;
    }, 250);
    return () => window.clearTimeout(timer);
  }, [map, model.markers]); // `me` is only read here for the first framing

  // The first GPS fix usually arrives after the stops are framed: re-frame once to include it.
  const framedMe = useRef(false);
  useEffect(() => {
    if (!me || framedMe.current || model.markers.length === 0) return;
    framedMe.current = true;
    if (!meNearRoute) return;
    const points: [number, number][] = [...model.markers.map((m): [number, number] => [m.lat, m.lng]), [me.lat, me.lng]];
    map.fitBounds(L.latLngBounds(points), padding());
  }, [map, me, meNearRoute, model.markers]);

  // Map-only view: every stop in sight, once the hidden sheet's new size has been measured.
  // After that the map is the driver's to pan and zoom.
  useEffect(() => {
    if (!overview || model.markers.length === 0) return;
    const bounds = L.latLngBounds(model.markers.map((m): [number, number] => [m.lat, m.lng]));
    const timer = window.setTimeout(() => map.fitBounds(bounds, padding()), 100);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, overview]);

  // Fly to the driver only when asked (focusMe changes), not on every GPS update.
  useEffect(() => {
    if (focusMe && me) map.flyTo([me.lat, me.lng], Math.max(map.getZoom(), 16), { duration: 0.6 });
  }, [map, focusMe]);

  // Keep the map sized to its container (rotation, viewport changes).
  useEffect(() => {
    const container = map.getContainer();
    const observer = new ResizeObserver(() => {
      map.invalidateSize();
      showCurrent();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [map]);

  const current = model.current;
  useEffect(() => {
    showCurrent();
    // Again when the overlays change size (the sheet is measured after the first render).
  }, [map, current, inset.top, inset.bottom, overview]);
  return null;
}

export default function RouteMap({ model, onSelect, me, focusMe, roadPath, inset = NO_INSET, overview = false }: Props) {
  // Draw completed first so pending/current pins sit on top.
  const ordered = useMemo(() => {
    const rank = { done: 0, attempted: 1, pending: 2, check: 3, current: 4 } as const;
    return [...model.markers].sort((a, b) => rank[a.state] - rank[b.state]);
  }, [model.markers]);
  const [zoom, setZoom] = useState(4);

  return (
    <MapContainer className="route-map" center={[39.5, -98.35]} zoom={4} zoomControl={false} attributionControl>
      <TileLayer
        className="tiles-dark"
        url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        maxZoom={19}
      />
      {roadPath && roadPath.length > 1 ? (
        // Distinct keys: Leaflet's setStyle can't remove a dashArray, so remount instead of updating.
        <Polyline key="road" positions={roadPath} pathOptions={{ color: '#4c8dff', weight: 5, opacity: 0.85 }} />
      ) : (
        model.path.length > 1 && (
          <Polyline key="straight" positions={model.path} pathOptions={{ color: '#4c8dff', weight: 3, opacity: 0.6, dashArray: '6 8' }} />
        )
      )}
      {/* Private driveways: where the truck turns in (dot on the road) and the drive to the house. */}
      {ordered
        .filter((m) => m.entry && m.driveway?.isPrivate && m.state !== 'done' && m.state !== 'attempted')
        .map((m) => (
          <Polyline
            key={`drive-${m.stopNumber}`}
            positions={[[m.entry!.lat, m.entry!.lng], [m.lat, m.lng]]}
            pathOptions={{ color: '#f5b301', weight: 3, opacity: 0.9, dashArray: '4 6' }}
            interactive={false}
          />
        ))}
      {ordered
        .filter((m) => m.entry && m.driveway?.isPrivate && m.state !== 'done' && m.state !== 'attempted')
        .map((m) => (
          <CircleMarker
            key={`entry-${m.stopNumber}`}
            center={[m.entry!.lat, m.entry!.lng]}
            radius={5}
            pathOptions={{ color: '#0b0d10', weight: 2, fillColor: '#f5b301', fillOpacity: 1 }}
            interactive={false}
          />
        ))}
      {ordered.map((m) => (
        <Marker
          key={m.stopNumber}
          position={[m.lat, m.lng]}
          icon={pinIcon(m, zoom)}
          zIndexOffset={m.state === 'current' ? 1000 : 0}
          eventHandlers={{ click: () => onSelect(m.stopNumber) }}
        />
      ))}
      {me && (
        <>
          {me.accuracy < 1000 && (
            <Circle center={[me.lat, me.lng]} radius={me.accuracy} pathOptions={{ color: '#4c8dff', weight: 1, fillOpacity: 0.12 }} />
          )}
          <Marker position={[me.lat, me.lng]} icon={meIcon} zIndexOffset={2000} interactive={false} />
        </>
      )}
      <Camera model={model} me={me} focusMe={focusMe} inset={inset} overview={overview} />
      <ZoomWatch onZoom={setZoom} />
    </MapContainer>
  );
}
