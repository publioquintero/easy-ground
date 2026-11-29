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
