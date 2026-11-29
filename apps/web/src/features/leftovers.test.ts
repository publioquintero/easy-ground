import { describe, expect, it } from 'vitest';
import { parseAddressLine } from './leftovers';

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
