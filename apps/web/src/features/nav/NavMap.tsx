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
  /** Bumped by the overview button: frame the whole route again. */
  overview?: number;
}

const FOLLOW_ZOOM = 18;

const arrowIcon = (heading: number) =>
  L.divIcon({
    className: '',
    html: `<div class="nav-puck"><div class="nav-arrow" style="transform: rotate(${Math.round(heading)}deg)"><svg viewBox="0 0 40 40" width="34" height="34"><path d="M20 5 32 33 20 26 8 33Z"/></svg></div></div>`,
    iconSize: [48, 48],
    iconAnchor: [24, 24],
  });

const destIcon = (label: string) =>
  L.divIcon({
    className: '',
    html: `<div class="nav-dest-pin"><span class="nav-dest-label">${label.replace(/[<>&"]/g, '')}</span><svg viewBox="0 0 24 32" width="30" height="40"><path d="M12 31s10-11.2 10-18.5A10 10 0 0 0 2 12.5C2 19.8 12 31 12 31Z"/><circle cx="12" cy="12.5" r="3.8" fill="#fff"/></svg></div>`,
    iconSize: [60, 66],
    iconAnchor: [30, 64],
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
function FrameRoute({ path, follow, overview, me, inset }: { path: Pt[] | null; follow: boolean; overview: number; me: Pt | null; inset: Props['inset'] }) {
  const map = useMap();
  const framed = useRef<{ path: Pt[]; overview: number } | null>(null);
  useEffect(() => {
    if (follow || !path || path.length < 2) return;
    if (framed.current?.path === path && framed.current.overview === overview) return;
    framed.current = { path, overview };
    const bounds = L.latLngBounds(path);
    if (me) bounds.extend(me);
    map.fitBounds(bounds, { paddingTopLeft: [40, inset.top + 30], paddingBottomRight: [70, inset.bottom + 30], maxZoom: 17 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, path, follow, overview]);
  return null;
}

export default function NavMap({ me, heading, path, doneIndex, dest, destLabel, follow, onUserPan, inset, overview = 0 }: Props) {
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
      {behind && <Polyline positions={behind} pathOptions={{ color: '#9aa0a6', weight: 8, opacity: 0.55, lineCap: 'round', lineJoin: 'round' }} interactive={false} />}
      {ahead && ahead.length > 1 && (
        <>
          <Polyline positions={ahead} pathOptions={{ color: '#1967d2', weight: 13, opacity: 1, lineCap: 'round', lineJoin: 'round' }} interactive={false} />
          <Polyline positions={ahead} pathOptions={{ color: '#4285f4', weight: 8, opacity: 1, lineCap: 'round', lineJoin: 'round' }} interactive={false} />
        </>
      )}
      <Marker position={dest} icon={destIcon(destLabel)} interactive={false} />
      {me && <Marker position={me} icon={arrowIcon(heading)} zIndexOffset={2000} interactive={false} />}
      <Follow me={me} follow={follow} inset={inset} onUserPan={onUserPan} />
      <FrameRoute path={path} follow={follow} overview={overview} me={me} inset={inset} />
    </MapContainer>
  );
}
