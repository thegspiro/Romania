/** Languages are chosen by name and stored as codes. */
import { describe, expect, it } from 'vitest';
import {
  LANGUAGE_MAX_LENGTH,
  OTHER_LANGUAGES,
  USUAL_LANGUAGES,
  languageName,
  unlistedLanguage,
} from '../../src/content/languages.js';

const all = [...USUAL_LANGUAGES, ...OTHER_LANGUAGES];

describe('languages of the source form', () => {
  it('starts with Romanian and offers every language once', () => {
    expect(USUAL_LANGUAGES[0]).toEqual({ code: 'ro', name: 'Romanian' });
    expect(new Set(all.map(({ code }) => code)).size).toBe(all.length);
    expect(new Set(all.map(({ name }) => name)).size).toBe(all.length);
    expect(all.length).toBeGreaterThan(150);
  });

  it('offers only codes that fit the column', () => {
    for (const { code } of all) expect(code.length).toBeLessThanOrEqual(LANGUAGE_MAX_LENGTH);
  });

  it('names a code, and leaves words as they are', () => {
    expect(languageName('hu')).toBe('Hungarian');
    expect(languageName('en-US')).toBe('American English');
    expect(languageName('English')).toBe('English');
    expect(languageName('ro; en')).toBe('ro; en');
  });

  it('offers a stored value the list does not have', () => {
    expect(unlistedLanguage('ro')).toBeNull();
    expect(unlistedLanguage('')).toBeNull();
    expect(unlistedLanguage('English')).toEqual({ code: 'English', name: 'English' });
  });
});
