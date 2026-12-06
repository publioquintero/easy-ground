import { useMemo } from 'react';
import { skipToken } from '@reduxjs/toolkit/query';
import { useBusinessNamesQuery } from '../../store/api';
import type { MapModel } from './mapModel';

/**
 * The names of the businesses on the route ("Walgreens"), by stop number. Only business
 * stops on the map are looked up; empty when Places isn't enabled on the server's key.
 */
export function useBusinessNames(model: MapModel): Record<number, string> {
  const items = useMemo(
    () =>
      model.markers
        .filter((m) => m.stop.business === true && m.state !== 'done')
        .map((m) => ({
          id: String(m.stopNumber),
          // The street (its house number picks the place); the suite and customer narrow it down.
          address: m.geo.formatted?.split(',')[0] ?? m.stop.addressRaw,
          unit: m.stop.addressLine2 ?? null,
          customer: m.stop.customerName ?? null,
          lat: Number(m.lat.toFixed(5)),
          lng: Number(m.lng.toFixed(5)),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    [model.markers],
  );
  // Ask once per set of businesses (keyed by their ids, not by every marker change).
  const key = items.map((i) => i.id).join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const request = useMemo(() => (items.length > 0 ? { items } : skipToken), [key]);
  const { data } = useBusinessNamesQuery(request);
  return useMemo(() => {
    const out: Record<number, string> = {};
    for (const n of data?.names ?? []) if (n.name) out[Number(n.id)] = n.name;
    return out;
  }, [data]);
}
