import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { skipToken } from '@reduxjs/toolkit/query';
import type { LabelAddress, StopDraft } from '@easy-ground/core';
import { useLazyPlaceDetailsQuery, usePlaceSuggestionsQuery, type PlaceSuggestion } from '../store/api';
import { labelFromPlace, parseAddressLine, routeMatches } from './leftovers';

export interface PickedAddress {
  label: LabelAddress;
  /** Shown in the list: "8952 N Cedar Pass Rd · Eagle Mountain, UT 84005". */
  text: string;
  /** A stop already on today's route (reopened instead of added). */
  stopNumber?: number;
}

interface Option {
  key: string;
  kind: 'route' | 'place' | 'typed';
  main: string;
  secondary: string;
  stop?: StopDraft;
  place?: PlaceSuggestion;
}

const newSession = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random()).slice(2));

/**
 * One address field with suggestions as the driver types: stops already on today's route
 * first (leftovers usually are), then real addresses near the route, and always the text as
 * typed. Picking one hands back a full address (with ZIP when known).
 */
export function AddressSearch({
  stops,
  near,
  onPick,
  autoFocus,
}: {
  stops: StopDraft[];
  /** Center of the route, to rank nearby addresses first. */
  near: { lat: number; lng: number } | null;
  onPick: (picked: PickedAddress) => void;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const session = useRef(newSession());
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  // Ask the server only once the driver pauses typing.
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(text.trim()), 250);
    return () => window.clearTimeout(t);
  }, [text]);
  const remote = usePlaceSuggestionsQuery(
    query.length >= 3 ? { q: query, ...(near ? { lat: near.lat, lng: near.lng } : {}), session: session.current } : skipToken,
  );
  const [fetchDetails] = useLazyPlaceDetailsQuery();

  const options = useMemo<Option[]>(() => {
    const typed = text.trim();
    if (typed.length < 2) return [];
    const onRoute = routeMatches(typed, stops).map<Option>((s) => ({
      key: `stop-${s.stopNumber}`,
      kind: 'route',
      main: `${s.addressRaw}${s.addressLine2 ? ` · ${s.addressLine2}` : ''}`,
      secondary: `GC #${s.stopNumber}${s.shelfId ? ` · SID ${s.shelfId}` : ''}${s.completed ? (s.attempt ? ' · not delivered' : ' · marked delivered') : ''}`,
      stop: s,
    }));
    // Server results for an older query are still shown (stale is better than flicker).
    const places = (query.length >= 3 ? (remote.data?.suggestions ?? []) : []).map<Option>((p) => ({
      key: `place-${p.id}`,
      kind: 'place',
      main: p.main,
      secondary: p.secondary,
      place: p,
    }));
    return [...onRoute, ...places, { key: 'typed', kind: 'typed', main: typed, secondary: 'Use as typed' }];
  }, [text, query, stops, remote.data]);

  useEffect(() => setActive(0), [options.length]);

  const reset = () => {
    setText('');
    setQuery('');
    setOpen(false);
    setProblem(null);
    session.current = newSession();
    inputRef.current?.focus();
  };

  const choose = async (o: Option) => {
    setProblem(null);
    if (o.kind === 'route' && o.stop) {
      const s = o.stop;
      onPick({
        label: { customerName: s.customerName, street: s.addressRaw, addressLine2: s.addressLine2, city: s.city ?? null, state: s.state ?? null, zip: s.zip ?? null, trackingNumber: null, source: 'ocr' },
        text: `${s.addressRaw}${s.addressLine2 ? ` · ${s.addressLine2}` : ''}`,
        stopNumber: s.stopNumber,
      });
      return reset();
    }
    if (o.kind === 'place' && o.place) {
      let address = o.place.address;
      if (!address) {
        setBusy(true);
        try {
          address = await fetchDetails({ id: o.place.id, session: session.current }, true).unwrap();
        } catch {
          address = null;
        } finally {
          setBusy(false);
        }
      }
      if (!address?.street) {
        setProblem('Could not get that address. Pick another or use it as typed.');
        return;
      }
      const label = labelFromPlace(address);
      const where = [address.city, [address.state, address.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      onPick({ label, text: `${address.street}${label.addressLine2 ? ` · ${label.addressLine2}` : ''}${where ? ` · ${where}` : ''}` });
      return reset();
    }
    const label = parseAddressLine(text);
    if (label) onPick({ label, text: text.trim() });
    reset();
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, options.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && options[active]) {
      e.preventDefault();
      void choose(options[active]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  const showList = open && options.length > 0;
  const loading = remote.isFetching && query.length >= 3;
  let groupShown = '';

  return (
    <div className="address-search">
      <div className="address-input">
        <span className="address-glyph" aria-hidden>⌕</span>
        <input
          ref={inputRef}
          type="text"
          inputMode="text"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
          placeholder="Start typing an address…"
          value={text}
          autoFocus={autoFocus}
          role="combobox"
          aria-label="Address"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList ? `${listId}-${active}` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 150)}
          onKeyDown={onKey}
        />
        {(loading || busy) && <span className="address-spinner" aria-label="Looking up" />}
        {text && !loading && !busy && (
          <button className="address-clear" onClick={reset} aria-label="Clear">×</button>
        )}
      </div>
      {showList && (
        <ul className="address-options" id={listId} role="listbox">
          {options.map((o, i) => {
            const group = o.kind === 'route' ? "On today's route" : o.kind === 'place' ? 'Addresses' : '';
            const heading = group && group !== groupShown ? group : null;
            if (heading) groupShown = group;
            return (
              <li key={o.key} role="presentation">
                {heading && <div className="address-group">{heading}</div>}
                <button
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className={`address-option kind-${o.kind}${i === active ? ' active' : ''}`}
                  // Keep focus in the field (no blur before the click lands).
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void choose(o)}
                >
                  <span className="address-main">{o.main}</span>
                  <span className="address-secondary">{o.secondary}</span>
                </button>
              </li>
            );
          })}
          {query.length >= 3 && remote.data?.provider === 'photon' && (
            <li className="address-source" role="presentation">Addresses: © OpenStreetMap</li>
          )}
        </ul>
      )}
      {problem && <p className="small amber-text">{problem}</p>}
    </div>
  );
}
