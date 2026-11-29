import { describe, expect, it } from 'vitest';
import type { StopDraft } from '@easy-ground/core';
import { stopMatches } from './StopReviewList';

const d: StopDraft = {
  stopNumber: 12, stopType: 'delivery', shelfId: '1203', packageCount: 1, customerName: 'Jane Roe',
  addressRaw: '8952 N CEDAR PASS RD', addressLine2: 'APT 4', completed: false,
};

describe('stopMatches', () => {
  it('finds by address words, SID, name or stop number', () => {
    expect(stopMatches(d, '')).toBe(true);
    expect(stopMatches(d, 'cedar 8952')).toBe(true);
    expect(stopMatches(d, '120')).toBe(true); // SID prefix
    expect(stopMatches(d, 'roe')).toBe(true);
    expect(stopMatches(d, '#12')).toBe(true);
    expect(stopMatches(d, '#1')).toBe(false);
    expect(stopMatches(d, 'oak')).toBe(false);
  });
});
