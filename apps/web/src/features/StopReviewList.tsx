import { useEffect, useMemo, useState } from 'react';
import { attemptLabel, shelfGroup, sortShelfGroups, type StopDraft } from '@easy-ground/core';
import { useAppDispatch, useAppSelector } from '../store';
import {
  currentStopSet,
  issueDismissed,
  nextFreeStopNumber,
  orderModeSet,
  stopAdded,
  stopRemoved,
  stopReviewed,
  stopUpdated,
} from '../store/routeSlice';
import { StopEditor } from './StopEditor';
import { formatWindow } from './time';

const ISSUE_LABEL: Record<string, string> = {
  truncated_address: 'Truncated address',
  missing_field: 'Missing field',
  duplicate_stop: 'Duplicate',
  suspect_house_number: 'Check address',
  inferred_stop_number: 'Stop # guessed',
};

const NEW = 'new' as const;

type Show = 'pending' | 'review' | 'done' | 'failed' | 'all';

/** Upper-case words of the query; a stop matches when its text has every one of them. */
const normalize = (s: string) => s.toUpperCase().replace(/[^A-Z0-9#]+/g, ' ').trim();

export function stopMatches(d: StopDraft, query: string): boolean {
  const words = normalize(query).split(' ').filter(Boolean);
  if (words.length === 0) return true;
  const hay = normalize([`#${d.stopNumber}`, d.addressRaw, d.addressLine2, d.customerName, d.shelfId && `SID ${d.shelfId}`].filter(Boolean).join(' '));
  const tokens = hay.split(' ');
  // A word matches the start of any token ("12" finds SID 1203 and house 1245; "#12" only stop 12).
  return words.every((w) => (w.startsWith('#') ? tokens.includes(w) : tokens.some((t) => t.startsWith(w))));
}

export function StopReviewList({ onShowOnMap, onNavigate }: { onShowOnMap?: () => void; onNavigate?: (stopNumber: number) => void } = {}) {
  const dispatch = useAppDispatch();
  const { drafts, issues, sourceName, geo, optimized, orderMode, settings, currentStopNumber } = useAppSelector((s) => s.route);
  const [editing, setEditing] = useState<number | typeof NEW | null>(null);
  const [query, setQuery] = useState('');
  const [show, setShow] = useState<Show>('pending');
  const [sid, setSid] = useState('');
  // Scroll to a stop once it's rendered (after clearing filters that hid it).
  const [scrollTo, setScrollTo] = useState<number | null>(null);
  useEffect(() => {
    if (scrollTo === null) return;
    document.getElementById(`stop-${scrollTo}`)?.scrollIntoView({ block: 'center' });
    setScrollTo(null);
  }, [scrollTo]);

  const issuesByStop = useMemo(() => {
    const map = new Map<number, string[]>();
    const add = (stopNumber: number, label: string) => {
      const labels = map.get(stopNumber) ?? [];
      if (!labels.includes(label)) map.set(stopNumber, [...labels, label]);
    };
    for (const issue of issues) {
      if (issue.stopNumber === undefined || issue.kind === 'duplicate_stop') continue;
      add(issue.stopNumber, ISSUE_LABEL[issue.kind] ?? issue.kind);
    }
    for (const [stopNumber, result] of Object.entries(geo)) {
      if (result.status === 'review') add(Number(stopNumber), 'Check map match');
      if (result.status === 'not_found') add(Number(stopNumber), 'Not found on map');
    }
    return map;
  }, [issues, geo]);
  const generalIssues = issues.filter((i) => i.stopNumber === undefined);
  const takenNumbers = drafts.map((d) => d.stopNumber);

  if (drafts.length === 0 && generalIssues.length === 0) return null;

  const pending = drafts.filter((d) => !d.completed);
  const packages = pending.reduce((sum, d) => sum + d.packageCount, 0);
  const flaggedStops = drafts.filter((d) => issuesByStop.has(d.stopNumber));
  const failedStops = drafts.filter((d) => d.completed && d.attempt);

  // Same order as the map: optimized driving order when chosen, else GroundCloud's "#".
  // Stops outside the optimized order (completed, added later) follow, by "#".
  const byOptimized = orderMode === 'optimized' && !!optimized;
  const position = new Map(byOptimized ? optimized.order.map((n, i) => [n, i + 1]) : []);
  const ordered = byOptimized
    ? [...drafts].sort(
        (a, b) =>
          (position.get(a.stopNumber) ?? Infinity) - (position.get(b.stopNumber) ?? Infinity) || a.stopNumber - b.stopNumber,
      )
    : drafts;
  const inView = (d: StopDraft) =>
    show === 'all' ||
    (show === 'pending' && !d.completed) ||
    (show === 'done' && d.completed) ||
    (show === 'failed' && d.completed && !!d.attempt) ||
    (show === 'review' && issuesByStop.has(d.stopNumber));
  // The stop being edited stays visible even if the edit moves it out of the filter.
  const groups = sortShelfGroups(drafts.map((d) => shelfGroup(d.shelfId)).filter((g): g is string => g !== null));
  const inSid = (d: StopDraft) => !sid || shelfGroup(d.shelfId) === sid;
  // A pending stop on the map can be driven to from here.
  const navigable = (d: (typeof drafts)[number]) => !d.completed && geo[d.stopNumber]?.lat != null;
  const listed = ordered.filter((d) => d.stopNumber === editing || (inView(d) && inSid(d) && stopMatches(d, query)));
  const current = drafts.find((d) => d.stopNumber === currentStopNumber && !d.completed);
  const jumpToCurrent = () => {
    if (!current) return;
    setQuery('');
    setSid('');
    setShow('pending');
    setScrollTo(current.stopNumber);
  };

  const blankStop: StopDraft = {
    stopNumber: nextFreeStopNumber(drafts),
    stopType: 'delivery',
    shelfId: null,
    packageCount: 1,
    customerName: null,
    addressRaw: '',
    addressLine2: null,
    completed: false,
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Stops</h2>
          <p className="muted small">
            {pending.length} pending · {packages} package{packages === 1 ? '' : 's'}
            {sourceName && <> · {sourceName}</>}
          </p>
        </div>
        {flaggedStops.length > 0 && editing === null && (
          <button className="button amber-btn" onClick={() => setEditing(flaggedStops[0].stopNumber)}>
            Review next ({flaggedStops.length})
          </button>
        )}
      </div>

      {optimized && (
        <div className="segmented list-order" role="group" aria-label="List order">
          <button className={!byOptimized ? 'on' : ''} onClick={() => dispatch(orderModeSet('groundcloud'))}>GC # order</button>
          <button className={byOptimized ? 'on' : ''} onClick={() => dispatch(orderModeSet('optimized'))}>Optimized order</button>
        </div>
      )}


      {generalIssues.map((issue, idx) => (
        <div key={idx} className="general-issue">
          <p className="small">
            <strong>{issue.kind === 'unparsed_row' ? 'Unread row' : 'Problem'}</strong> (image/page {issue.page}): {issue.detail}
          </p>
          <div className="row tight">
            {issue.kind === 'unparsed_row' && (
              <button className="button small-btn" onClick={() => setEditing(NEW)}>Add as stop</button>
            )}
            <button className="button ghost small-btn" onClick={() => dispatch(issueDismissed(idx))}>Dismiss</button>
          </div>
        </div>
      ))}

      <div className="list-filters">
        <input
          type="search"
          className="search"
          placeholder="Search address, SID, name or #"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search stops"
        />
        <div className="filter-row">
          {groups.length > 1 && (
            <label className="pill pill-select list-sid">
              <span className="muted">SID</span>
              <select value={sid} onChange={(e) => setSid(e.target.value)} aria-label="Only this SID group">
                <option value="">All</option>
                {groups.map((g) => (
                  <option key={g} value={g}>
                    {g === 'FL' ? 'FL' : `${g}…`} ({drafts.filter((d) => !d.completed && shelfGroup(d.shelfId) === g).length})
                  </option>
                ))}
              </select>
            </label>
          )}
          {current && (
            <button className="pill pill-jump" onClick={jumpToCurrent}>
              ↓ Current #{current.stopNumber}
            </button>
          )}
        </div>
        <div className="segmented" role="group" aria-label="Show">
          {(
            [
              ['pending', `Pending ${pending.length}`],
              ['review', `Review ${flaggedStops.length}`],
              ['done', `Done ${drafts.length - pending.length}`],
              ...(failedStops.length > 0 || show === 'failed' ? [['failed', `Not delivered ${failedStops.length}`] as const] : []),
              ['all', 'All'],
            ] as const
          ).map(([value, label]) => (
            <button key={value} className={show === value ? 'on' : ''} onClick={() => setShow(value)}>{label}</button>
          ))}
        </div>
      </div>
      {listed.length === 0 && (
        <p className="muted small empty-note">
          No stops {query ? <>match “{query}”</> : 'here'}.{' '}
          {(query || sid || show !== 'all') && (
            <button className="link" onClick={() => { setQuery(''); setSid(''); setShow('all'); }}>Show all</button>
          )}
        </p>
      )}
      <ol className="stops">
        {listed.map((d) => {
          const seq = position.get(d.stopNumber);
          const flags = issuesByStop.get(d.stopNumber);
          const isEditing = editing === d.stopNumber;
          return (
            <li
              key={d.stopNumber}
              id={`stop-${d.stopNumber}`}
              className={`stop-item${isEditing ? ' editing' : ''}${d.stopNumber === current?.stopNumber ? ' is-current' : ''}`}
            >
              <div className="stop-row">
                <button
                  type="button"
                  className={`stop${d.completed ? (d.attempt ? ' done failed' : ' done') : ''}${flags ? ' flagged' : ''}`}
                  aria-expanded={isEditing}
                  onClick={() => setEditing(isEditing ? null : d.stopNumber)}
                >
                  <span className="num">
                    {seq ?? d.stopNumber}
                    {geo[d.stopNumber]?.status === 'ok' && <span className="located" title="On the map" />}
                    {seq !== undefined && <span className="gc-num">#{d.stopNumber}</span>}
                  </span>
                  <div className="body">
                    <div className="addr">
                      {d.addressRaw || <span className="bad">No address</span>}
                      {d.addressLine2 && <span className="addr2"> · {d.addressLine2}</span>}
                    </div>
                    <div className="meta">
                      {d.customerName}
                      {geo[d.stopNumber]?.formatted && geo[d.stopNumber].status !== 'ok' && (
                        <span className="match">→ {geo[d.stopNumber].formatted}</span>
                      )}
                      {d.business && (
                        <span className="tag business" title={d.businessSource === 'verified' ? 'Verified by address' : undefined}>
                          Business{d.businessSource === 'verified' ? ' ✓' : ''}
                        </span>
                      )}
                      {d.stopType === 'pickup' && (
                        <span className="tag pickup">Pickup {formatWindow(d.pickupWindow ?? settings.pickupWindow)}</span>
                      )}
                      {d.source === 'label' && <span className="tag pickup">From label</span>}
                      {d.source === 'leftover' && <span className="tag pickup">Leftover</span>}
                      {d.completed &&
                        (d.attempt ? (
                          <span className="tag bad">Not delivered · {attemptLabel(d.attempt.reason)}</span>
                        ) : (
                          <span className="tag">Delivered</span>
                        ))}
                      {flags?.map((f) => <span key={f} className="tag amber">{f}</span>)}
                    </div>
                  </div>
                  <div className="pkg">
                    <strong>{d.packageCount}</strong>
                    <span>SID {d.shelfId ?? '—'}</span>
                  </div>
                </button>
                {onNavigate && navigable(d) && (
                  <button
                    type="button"
                    className="stop-nav"
                    onClick={() => onNavigate(d.stopNumber)}
                    aria-label={`Navigate to ${d.addressRaw}`}
                    title="Navigate"
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden fill="currentColor">
                      <path d="M3 11 21 3l-8 18-2-8-8-2Z" />
                    </svg>
                  </button>
                )}
              </div>
              {isEditing && d.completed && d.attempt && (
                <div className="row tight show-on-map">
                  <button
                    className="button small-btn"
                    onClick={() => {
                      dispatch(stopUpdated({ stopNumber: d.stopNumber, changes: { completed: false, attempt: null } }));
                      setEditing(null);
                    }}
                  >
                    ↻ Try again (back to pending)
                  </button>
                </div>
              )}
              {isEditing && onShowOnMap && !d.completed && geo[d.stopNumber]?.lat != null && (
                <div className="row tight show-on-map">
                  <button className="button small-btn" onClick={() => { dispatch(currentStopSet(d.stopNumber)); onShowOnMap(); }}>
                    ◎ Go to this stop on the map
                  </button>
                  {onNavigate && (
                    <button className="button primary small-btn" onClick={() => onNavigate(d.stopNumber)}>
                      Navigate
                    </button>
                  )}
                </div>
              )}
              {isEditing && (
                <StopEditor
                  key={d.stopNumber}
                  stop={d}
                  flags={flags}
                  takenNumbers={takenNumbers}
                  onCancel={() => setEditing(null)}
                  onSave={(changes) => {
                    dispatch(stopUpdated({ stopNumber: d.stopNumber, changes }));
                    setEditing(null);
                  }}
                  onLooksRight={flags ? () => { dispatch(stopReviewed(d.stopNumber)); setEditing(null); } : undefined}
                  onDelete={() => {
                    dispatch(stopRemoved(d.stopNumber));
                    setEditing(null);
                  }}
                />
              )}
            </li>
          );
        })}
      </ol>

      {editing === NEW ? (
        <div className="new-stop">
          <h3>New stop</h3>
          <StopEditor
            stop={blankStop}
            isNew
            takenNumbers={takenNumbers}
            onCancel={() => setEditing(null)}
            onSave={(stop) => {
              dispatch(stopAdded(stop));
              setEditing(null);
            }}
          />
        </div>
      ) : (
        <div className="row">
          <button className="button ghost" onClick={() => setEditing(NEW)}>+ Add stop</button>
        </div>
      )}
    </section>
  );
}
