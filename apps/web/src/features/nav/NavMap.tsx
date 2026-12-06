import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Marker, MapContainer, Polyline, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import type { Pt } from './navModel';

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
}

const FOLLOW_ZOOM = 18;

const arrowIcon = (heading: number) =>
  L.divIcon({
    className: '',
    html: `<div class="nav-arrow" style="transform: rotate(${Math.round(heading)}deg)"><svg viewBox="0 0 40 40" width="40" height="40"><path d="M20 4 33 34 20 27 7 34Z"/></svg></div>`,
    iconSize: [40, 40],
    iconAnchor: [20, 20],
  });

const destIcon = (label: string) =>
  L.divIcon({
    className: '',
    html: `<div class="nav-dest-pin"><span>${label.replace(/[<>&"]/g, '')}</span></div>`,
    iconSize: [44, 52],
    iconAnchor: [22, 50],
  });

/** Keeps the driver in the lower part of the screen, so more of the road ahead shows. */
function Follow({ me, follow, inset, onUserPan }: Pick<Props, 'me' | 'follow' | 'inset' | 'onUserPan'>) {
  const map = useMap();
  const moving = useRef(false);
  useMapEvents({
    dragstart: () => {
      if (!moving.current) onUserPan();
    },
  });
  useEffect(() => {
    if (!follow || !me) return;
    // Keep the driver's own zoom once they're close in; start at street level.
    const zoom = map.getZoom() >= 15 ? map.getZoom() : FOLLOW_ZOOM;
    const size = map.getSize();
    // Where the driver should sit: two thirds down the space the overlays leave.
    const visibleTop = inset.top;
    const visibleBottom = size.y - inset.bottom;
    const targetY = visibleTop + (visibleBottom - visibleTop) * 0.68;
    const point = map.project(me, zoom).add([0, size.y / 2 - targetY]);
    moving.current = true;
    map.setView(map.unproject(point, zoom), zoom, { animate: true, duration: 0.5 } as L.ZoomPanOptions);
    const t = window.setTimeout(() => (moving.current = false), 600);
    return () => window.clearTimeout(t);
  }, [map, me?.[0], me?.[1], follow, inset.top, inset.bottom]);

  useEffect(() => {
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(map.getContainer());
    return () => observer.disconnect();
  }, [map]);
  return null;
}

/** When not following, frame the whole route once it arrives. */
function FrameRoute({ path, follow }: { path: Pt[] | null; follow: boolean }) {
  const map = useMap();
  const framed = useRef<Pt[] | null>(null);
  useEffect(() => {
    if (follow || !path || path.length < 2 || framed.current === path) return;
    framed.current = path;
    map.fitBounds(L.latLngBounds(path), { padding: [40, 40], maxZoom: 17 });
  }, [map, path, follow]);
  return null;
}

export default function NavMap({ me, heading, path, doneIndex, dest, destLabel, follow, onUserPan, inset }: Props) {
  const ahead = path ? path.slice(Math.max(0, doneIndex)) : null;
  const behind = path && doneIndex > 0 ? path.slice(0, doneIndex + 1) : null;
  return (
    <MapContainer className="nav-map" center={me ?? dest} zoom={FOLLOW_ZOOM} zoomControl={false} attributionControl>
      <TileLayer
        className="tiles-dark"
        url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        maxZoom={19}
      />
      {behind && <Polyline positions={behind} pathOptions={{ color: '#8b95a3', weight: 7, opacity: 0.5 }} interactive={false} />}
      {ahead && ahead.length > 1 && (
        <>
          <Polyline positions={ahead} pathOptions={{ color: '#0b3d91', weight: 11, opacity: 0.9 }} interactive={false} />
          <Polyline positions={ahead} pathOptions={{ color: '#4c8dff', weight: 7, opacity: 1 }} interactive={false} />
        </>
      )}
      <Marker position={dest} icon={destIcon(destLabel)} interactive={false} />
      {me && <Marker position={me} icon={arrowIcon(heading)} zIndexOffset={2000} interactive={false} />}
      <Follow me={me} follow={follow} inset={inset} onUserPan={onUserPan} />
      <FrameRoute path={path} follow={follow} />
    </MapContainer>
  );
}
