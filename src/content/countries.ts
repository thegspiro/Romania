/**
 * The countries the place form offers, by name.
 *
 * The code is what is stored, because the geocoder is asked with it. Only
 * countries of today are here: what a place belonged to in 1941 is said in its
 * historical names.
 */

export interface CountryChoice {
  code: string;
  name: string;
}

/** Regions and test values ICU names that are not countries. */
const NOT_COUNTRIES = new Set(['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ']);

const names = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });

export function countryName(code: string): string {
  try {
    return names.of(code) ?? code;
  } catch {
    return code;
  }
}

function currentCountries(): CountryChoice[] {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const found: CountryChoice[] = [];
  for (const first of letters) {
    for (const second of letters) {
      const code = first + second;
      const name = names.of(code);
      if (name === undefined || NOT_COUNTRIES.has(code)) continue;
      // A withdrawn code (SU, DD, YU) is rewritten to one of today's.
      if (Intl.getCanonicalLocales(`und-${code}`)[0] !== `und-${code}`) continue;
      found.push({ code, name });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

export const COUNTRIES: readonly CountryChoice[] = currentCountries();

/** The list, with a stored code it does not have added to it. */
export function countryChoices(stored: unknown): readonly CountryChoice[] {
  if (typeof stored !== 'string' || stored === '') return COUNTRIES;
  if (COUNTRIES.some(({ code }) => code === stored)) return COUNTRIES;
  return [{ code: stored, name: countryName(stored) }, ...COUNTRIES];
}
