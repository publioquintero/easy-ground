import { describe, expect, it } from 'vitest';
import { labelFromPlace, parseAddressLine, routeMatches } from './leftovers';

describe('parseAddressLine', () => {
  it('reads a full pasted address', () => {
    expect(parseAddressLine('123 n Main St, Apt 4, Eagle Mountain, UT 84005-1234')).toMatchObject({
      street: '123 N MAIN ST', addressLine2: 'APT 4', city: 'EAGLE MOUNTAIN', state: 'UT', zip: '84005',
    });
  });

  it('reads a bare street, with or without a ZIP', () => {
    expect(parseAddressLine('  8952 N cedar pass rd ')).toMatchObject({ street: '8952 N CEDAR PASS RD', zip: null, city: null });
    expect(parseAddressLine('8952 N Cedar Pass Rd 84005')).toMatchObject({ street: '8952 N CEDAR PASS RD', zip: '84005' });
  });

  it('skips blank lines', () => {
    expect(parseAddressLine('   ')).toBeNull();
  });
});

describe('routeMatches', () => {
  const stops = [
    { stopNumber: 1, addressRaw: '8952 N CEDAR PASS RD', completed: true },
    { stopNumber: 2, addressRaw: '8950 N CEDAR PASS RD', completed: false },
    { stopNumber: 3, addressRaw: '120 E OAK AVE', addressLine2: 'APT 4', completed: false },
  ];

  it('matches partial words, pending stops first', () => {
    expect(routeMatches('895 ced', stops).map((s) => s.stopNumber)).toEqual([2, 1]);
    expect(routeMatches('8952', stops).map((s) => s.stopNumber)).toEqual([1]);
    expect(routeMatches('oak apt 4', stops).map((s) => s.stopNumber)).toEqual([3]);
    expect(routeMatches('x', stops)).toEqual([]);
  });
});

describe('labelFromPlace', () => {
  it('turns a suggestion into a label with its ZIP and unit', () => {
    expect(labelFromPlace({ street: '8952 N Cedar Pass Rd', unit: '4', city: 'Eagle Mountain', state: 'UT', zip: '84005' })).toMatchObject({
      street: '8952 N CEDAR PASS RD', addressLine2: '# 4', city: 'EAGLE MOUNTAIN', state: 'UT', zip: '84005',
    });
  });
});
