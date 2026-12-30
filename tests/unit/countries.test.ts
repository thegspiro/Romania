/** Countries are chosen by name and stored as the code the geocoder is asked with. */
import { describe, expect, it } from 'vitest';
import { COUNTRIES, countryChoices, countryName } from '../../src/content/countries.js';

describe('countries of the place form', () => {
  const codes = COUNTRIES.map(({ code }) => code);

  it('offers the countries of today, once each', () => {
    expect(codes).toEqual(expect.arrayContaining(['RO', 'MD', 'HU', 'UA', 'DE', 'US']));
    expect(new Set(codes).size).toBe(codes.length);
    expect(new Set(COUNTRIES.map(({ name }) => name)).size).toBe(codes.length);
    expect(codes.length).toBeGreaterThan(190);
  });

  it('offers no region, no test value and no country that is gone', () => {
    for (const code of ['EU', 'UN', 'ZZ', 'XA', 'SU', 'YU', 'DD', 'CS']) {
      expect(codes).not.toContain(code);
    }
  });

  it('keeps a stored code the list does not have', () => {
    expect(countryChoices('SU')[0]?.code).toBe('SU');
    expect(countryChoices('RO')).toBe(COUNTRIES);
    expect(countryChoices(undefined)).toBe(COUNTRIES);
  });

  it('names a code, and leaves anything else as it is', () => {
    expect(countryName('RO')).toBe('Romania');
    expect(countryName('not a code')).toBe('not a code');
  });
});
