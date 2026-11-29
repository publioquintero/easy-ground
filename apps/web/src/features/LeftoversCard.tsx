import { useState } from 'react';
import { matchLabelToStops, stopFromLabel, type StopDraft } from '@easy-ground/core';
import { useAppDispatch, useAppSelector } from '../store';
import { useGeocodeMutation } from '../store/api';
import { groupOrderSet, nextFreeStopNumber, optimizeRequested, stopAdded, stopsLocated, stopUpdated } from '../store/routeSlice';
import { parseAddressLine } from './leftovers';

/**
 * Boxes still on the truck at the end of the route: paste or type their addresses (one per
 * line), and they go on the map and into an optimized order, ready to open in Google Maps.
 * An address that is already a stop is reopened instead of added twice.
 */
export function LeftoversCard({ onAdded }: { onAdded?: () => void } = {}) {
  const dispatch = useAppDispatch();
  const { drafts, area, geo } = useAppSelector((s) => s.route);
  const [geocode, { isLoading }] = useGeocodeMutation();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<{ tone: 'good' | 'amber-text'; text: string } | null>(null);

  // No manifest: the typed addresses are the route.
  const newRoute = drafts.length === 0;
  const source: StopDraft['source'] = newRoute ? 'manual' : 'leftover';

  const lines = text.split('\n').map(parseAddressLine).filter((l) => l !== null);

  async function addAll() {
    setMessage(null);
    let next = nextFreeStopNumber(drafts);
    const added: StopDraft[] = [];
    const reopened: number[] = [];
    // Reopened stops that were never put on the map get located with the new ones.
    const relocate: StopDraft[] = [];
    let already = 0;
    for (const label of lines) {
      const match = matchLabelToStops(label, [...drafts, ...added]);
      if (match.kind !== 'none') {
        // A stop marked delivered with its box still on the truck: it's pending again.
        if (match.stop.completed) {
          dispatch(stopUpdated({ stopNumber: match.stop.stopNumber, changes: { completed: false } }));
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
    const toLocate = [...added, ...relocate].filter((d) => area || d.zip);
    const complete = toLocate.length === added.length + relocate.length;
    if (!complete) {
      setMessage({ tone: 'amber-text', text: `${summary}. Set the route area to put them on the map.` });
    }
    if (toLocate.length > 0) {
      const where = area ?? { zip: toLocate.find((d) => d.zip)!.zip! };
      const response = await geocode({
        area: where,
        addresses: toLocate.map((d) => ({ id: String(d.stopNumber), address: d.addressRaw, ...(d.zip ? { zip: d.zip } : {}) })),
      });
      const results = 'data' in response ? (response.data?.results ?? []) : [];
      dispatch(stopsLocated(results));
      const missed = results.filter((r) => r.status === 'not_found' || r.status === 'error').length;
      if (complete) {
        setMessage(
          missed > 0
            ? { tone: 'amber-text', text: `${summary}. ${missed} not found on the map — fix them in Stops.` }
            : { tone: 'good', text: `${summary}. Route optimized — open it in Google Maps from the map.` },
        );
      }
    } else if (complete) {
      setMessage({ tone: 'good', text: `${summary}. Route optimized.` });
    }
    // Reorder everything still pending (the new stops included) from where the driver is.
    // New stops have no SID, so a SID-only view would hide them: show the whole route.
    dispatch(groupOrderSet([]));
    dispatch(optimizeRequested());
    setText('');
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>{newRoute ? 'Type addresses' : 'Leftover packages'}</h2>
          <p className="muted small">
            {newRoute
              ? 'No manifest? Paste or type the addresses and get an optimized route.'
              : 'Boxes still on the truck? Add their addresses and get an optimized route.'}
          </p>
        </div>
        {!open && !newRoute && (
          <button className="button small-btn" onClick={() => setOpen(true)}>Add addresses</button>
        )}
      </div>
      {(open || newRoute) && (
        <>
          <label className="field" style={{ marginTop: 12 }}>
            <span>One address per line</span>
            <textarea
              rows={5}
              value={text}
              placeholder={'123 N Main St\n456 E Oak Ave, Apt 2, Eagle Mountain, UT 84005'}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <div className="row">
            <button className="button primary" disabled={lines.length === 0 || isLoading} onClick={() => void addAll()}>
              {isLoading ? 'Locating…' : `Add ${lines.length || ''} & optimize`}
            </button>
            {!newRoute && <button className="button ghost" onClick={() => { setOpen(false); setText(''); }}>Close</button>}
          </div>
        </>
      )}
      {message && <p className={`small ${message.tone}`} style={{ marginTop: 10 }}>{message.text}</p>}
    </section>
  );
}
