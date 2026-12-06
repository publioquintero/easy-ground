import type { LabelAddress } from '@easy-ground/core';

/**
 * Read one typed or pasted address line: "123 N MAIN ST, APT 4, EAGLE MOUNTAIN, UT 84005".
 * The street is the first part; a trailing ZIP (and state) are kept for geocoding; an
 * "APT/UNIT/STE/#" part becomes line 2. Null for a blank line.
 */
export function parseAddressLine(line: string): LabelAddress | null {
  let text = line.trim().replace(/\s+/g, ' ');
  if (!text) return null;
  let zip: string | null = null;
  let state: string | null = null;
  const tail = /[,\s]+(?:([A-Z]{2})\s+)?(\d{5})(?:-\d{4})?$/i.exec(text);
  if (tail) {
    zip = tail[2];
    text = text.slice(0, tail.index);
    // Only a state after a city ("…, Eagle Mountain UT"): "…PASS RD 84005" keeps its "RD".
    if (tail[1] && text.includes(',')) state = tail[1].toUpperCase();
    else if (tail[1]) text = `${text} ${tail[1]}`;
  }
  const parts = text.split(',').map((p) => p.trim()).filter(Boolean);
  const street = (parts.shift() ?? '').toUpperCase();
  if (!street) return null;
  const unitIdx = parts.findIndex((p) => /^(APT|UNIT|STE|SUITE|#|LOT|BLDG|TRLR)\b/i.test(p));
  const addressLine2 = unitIdx >= 0 ? parts.splice(unitIdx, 1)[0].toUpperCase() : null;
  const city = parts[0]?.toUpperCase() ?? null;
  return { customerName: null, street, addressLine2, city, state, zip, trackingNumber: null, source: 'ocr' };
}

/** A suggestion's full address as a label (what a scanned box would give). */
export function labelFromPlace(place: { street: string; unit?: string | null; city?: string | null; state?: string | null; zip?: string | null }): LabelAddress {
  return {
    customerName: null,
    street: place.street.toUpperCase(),
    addressLine2: place.unit ? (/^(APT|UNIT|STE|SUITE|#|LOT|BLDG|TRLR)\b/i.test(place.unit) ? place.unit : `# ${place.unit}`).toUpperCase() : null,
    city: place.city?.toUpperCase() ?? null,
    state: place.state?.toUpperCase() ?? null,
    zip: place.zip ?? null,
    trackingNumber: null,
    source: 'ocr',
  };
}

const words = (s: string) => s.toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').split(' ').filter(Boolean);

/**
 * Stops on today's route that fit what the driver is typing ("895 ced" → 8952 N CEDAR PASS RD):
 * every typed word starts some word of the address. Pending stops first.
 */
export function routeMatches<T extends { stopNumber: number; addressRaw: string; addressLine2?: string | null; completed: boolean }>(
  query: string,
  stops: T[],
  limit = 4,
): T[] {
  const typed = words(query);
  if (typed.length === 0 || query.trim().length < 2) return [];
  return stops
    .filter((s) => {
      const have = words(`${s.addressRaw} ${s.addressLine2 ?? ''}`);
      return typed.every((t) => have.some((h) => h.startsWith(t)));
    })
    .sort((a, b) => Number(a.completed) - Number(b.completed) || a.stopNumber - b.stopNumber)
    .slice(0, limit);
}
