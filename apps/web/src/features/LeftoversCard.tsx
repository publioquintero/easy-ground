import { useMemo, useState } from 'react';
import { matchLabelToStops, stopFromLabel, type StopDraft } from '@easy-ground/core';
import { useAppDispatch, useAppSelector } from '../store';
import { useGeocodeMutation, type RouteArea } from '../store/api';
import { groupOrderSet, nextFreeStopNumber, optimizeRequested, stopAdded, stopsLocated, stopUpdated } from '../store/routeSlice';
import { AddressSearch, type PickedAddress } from './AddressSearch';
import { parseAddressLine } from './leftovers';

/**
 * Boxes still on the truck at the end of the route: type each address and pick it from the
 * suggestions (stops already on the route first, then real addresses), or paste a list.
 * They go on the map and into an optimized order. An address that is already a stop is
 * reopened instead of added twice.
 */
export function LeftoversCard({ onAdded }: { onAdded?: () => void } = {}) {
  const dispatch = useAppDispatch();
  const { drafts, area, geo } = useAppSelector((s) => s.route);
  const [geocode, { isLoading }] = useGeocodeMutation();
  const [picked, setPicked] = useState<PickedAddress[]>([]);
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState('');
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<{ tone: 'good' | 'amber-text'; text: string } | null>(null);

  // No manifest: the typed addresses are the route.
  const newRoute = drafts.length === 0;
  const source: StopDraft['source'] = newRoute ? 'manual' : 'leftover';

  // The middle of the stops on the map: suggestions near the route come first.
  const near = useMemo(() => {
    const points = Object.values(geo).filter((g) => g.lat !== null && g.lng !== null);
    if (points.length === 0) return null;
    return {
      lat: points.reduce((s, g) => s + g.lat!, 0) / points.length,
      lng: points.reduce((s, g) => s + g.lng!, 0) / points.length,
    };
  }, [geo]);

  const pick = (p: PickedAddress) => {
    setMessage(null);
    setPicked((list) =>
      list.some((x) => (p.stopNumber !== undefined && x.stopNumber === p.stopNumber) || x.text === p.text) ? list : [...list, p],
    );
  };
  const addPasted = () => {
    const lines = pasted.split('\n').map((line) => ({ line: line.trim(), label: parseAddressLine(line) }));
    for (const { line, label } of lines) if (label) pick({ label, text: line });
    setPasted('');
    setPasting(false);
  };

  async function addAll() {
    setMessage(null);
    let next = nextFreeStopNumber(drafts);
    const added: StopDraft[] = [];
    const reopened: number[] = [];
    // Reopened stops that were never put on the map get located with the new ones.
    const relocate: StopDraft[] = [];
    let already = 0;
    for (const { label, stopNumber } of picked) {
      const existing = stopNumber !== undefined ? drafts.find((d) => d.stopNumber === stopNumber) : undefined;
      const match = existing ? { kind: 'address' as const, stop: existing } : matchLabelToStops(label, [...drafts, ...added]);
      if (match.kind !== 'none') {
        // A stop marked delivered with its box still on the truck: it's pending again.
        if (match.stop.completed) {
          dispatch(stopUpdated({ stopNumber: match.stop.stopNumber, changes: { completed: false, attempt: null } }));
          reopened.push(match.stop.stopNumber);
          const g = geo[match.stop.stopNumber];
          if (!g || g.lat === null) relocate.push(match.stop);
        } else already += 1;
        continue;
      }
      const draft: StopDraft = { ...stopFromLabel(label, next++), source };
      dispatch(stopAdded(draft));
      added.push(draft);
    }

    const parts = [
      added.length > 0 && `${added.length} added`,
      reopened.length > 0 && `${reopened.length} reopened (${reopened.map((n) => `#${n}`).join(', ')})`,
      already > 0 && `${already} already pending`,
    ].filter(Boolean);
    const summary = parts.join(' · ');

    if (added.length > 0 || reopened.length > 0) onAdded?.();
    // Where to look: the route area, else what the picked address itself says (ZIP or city).
    const areaOf = (d: StopDraft): RouteArea | null =>
      area ?? (d.zip ? { zip: d.zip } : d.city && d.state ? { city: d.city, state: d.state } : null);
    const toLocate = [...added, ...relocate].filter((d) => areaOf(d) !== null);
    const complete = toLocate.length === added.length + relocate.length;
    if (!complete) {
      setMessage({ tone: 'amber-text', text: `${summary}. Set the route area to put them on the map.` });
    }
    if (toLocate.length > 0) {
      const response = await geocode({
        area: areaOf(toLocate[0])!,
        addresses: toLocate.map((d) => ({
          id: String(d.stopNumber),
          // A suggestion's city goes along when there's no ZIP, so the geocoder finds the right town.
          address: !d.zip && d.city ? `${d.addressRaw}, ${d.city}${d.state ? `, ${d.state}` : ''}` : d.addressRaw,
          ...(d.zip ? { zip: d.zip } : {}),
        })),
      });
      const results = 'data' in response ? (response.data?.results ?? []) : [];
      dispatch(stopsLocated(results));
      const missed = results.filter((r) => r.status === 'not_found' || r.status === 'error').length;
      if (complete) {
        setMessage(
          missed > 0
            ? { tone: 'amber-text', text: `${summary}. ${missed} not found on the map — fix them in Stops.` }
            : { tone: 'good', text: `${summary}. Route optimized — tap Navigate on the map.` },
        );
      }
    } else if (complete) {
      setMessage({ tone: 'good', text: `${summary}. Route optimized.` });
    }
    // Reorder everything still pending (the new stops included) from where the driver is.
    // New stops have no SID, so a SID-only view would hide them: show the whole route.
    dispatch(groupOrderSet([]));
    dispatch(optimizeRequested());
    setPicked([]);
  }

  const showForm = open || newRoute;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>{newRoute ? 'Type addresses' : 'Leftover packages'}</h2>
          <p className="muted small">
            {newRoute
              ? 'No manifest? Add the addresses and get an optimized route.'
              : 'Boxes still on the truck? Add their addresses and get an optimized route.'}
          </p>
        </div>
        {!showForm && (
          <button className="button small-btn" onClick={() => setOpen(true)}>Add addresses</button>
        )}
      </div>
      {showForm && (
        <>
          <div style={{ marginTop: 12 }}>
            <AddressSearch stops={drafts} near={near} onPick={pick} autoFocus={open} />
          </div>

          {picked.length > 0 && (
            <ul className="picked-list" aria-label="Addresses to add">
              {picked.map((p, i) => (
                <li key={`${p.text}-${i}`} className="picked">
                  <span className="picked-text">
                    {p.text}
                    {p.stopNumber !== undefined && <span className="tag">GC #{p.stopNumber}</span>}
                  </span>
                  <button className="picked-remove" onClick={() => setPicked((l) => l.filter((_, j) => j !== i))} aria-label={`Remove ${p.text}`}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}

          {pasting ? (
            <label className="field" style={{ marginTop: 12 }}>
              <span>Paste a list — one address per line</span>
              <textarea
                rows={4}
                value={pasted}
                placeholder={'123 N Main St\n456 E Oak Ave, Apt 2, Eagle Mountain, UT 84005'}
                onChange={(e) => setPasted(e.target.value)}
              />
              <div className="row tight">
                <button className="button small-btn" disabled={!pasted.trim()} onClick={addPasted}>Add to list</button>
                <button className="button ghost small-btn" onClick={() => { setPasting(false); setPasted(''); }}>Cancel</button>
              </div>
            </label>
          ) : (
            <button className="link-btn" onClick={() => setPasting(true)}>Paste a list instead</button>
          )}

          <div className="row">
            <button className="button primary" disabled={picked.length === 0 || isLoading} onClick={() => void addAll()}>
              {isLoading ? 'Locating…' : picked.length > 0 ? `Add ${picked.length} & optimize` : 'Add & optimize'}
            </button>
            {!newRoute && (
              <button className="button ghost" onClick={() => { setOpen(false); setPicked([]); setPasting(false); }}>Close</button>
            )}
          </div>
        </>
      )}
      {message && <p className={`small ${message.tone}`} style={{ marginTop: 10 }}>{message.text}</p>}
    </section>
  );
}
