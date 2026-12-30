/**
 * The languages the forms offer, by name.
 *
 * What is stored stays the code (`ro`), because a page's `lang` attribute, a
 * Zotero import and the citation style all read codes. The style uses it: a
 * title it takes for English is printed in title case, and a source with no
 * language is taken for English.
 */

export interface LanguageChoice {
  code: string;
  name: string;
}

/** Offered first: the languages of most sources on Romania and its neighbours. */
const USUAL = ['ro', 'en', 'de', 'hu', 'fr', 'ru'] as const;

/** Languages a historian of the region meets that have no current two-letter code. */
const ADDED: Readonly<Record<string, string>> = {
  rup: 'Aromanian',
  lad: 'Ladino',
  ota: 'Ottoman Turkish',
  rom: 'Romani',
  sh: 'Serbo-Croatian',
};

/** The column holding it, `content_item.language`, is this long. */
export const LANGUAGE_MAX_LENGTH = 20;

const names = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' });

/**
 * "Romanian" for `ro`.
 *
 * What an import wrote in words ("English") is no code, and comes back as it
 * was written.
 */
export function languageName(code: string): string {
  const added = ADDED[code.toLowerCase()];
  if (added !== undefined) return added;
  try {
    return names.of(code) ?? code;
  } catch {
    // Not the shape of a language tag at all.
    return code;
  }
}

/**
 * Every two-letter code in use.
 *
 * A code that only renames another is left out, and so is a second one with the
 * same name (`tw` beside `ak`, both Akan), between which nobody could choose.
 */
function currentCodes(): string[] {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const codes = new Map<string, string>();
  for (const first of letters) {
    for (const second of letters) {
      const code = first + second;
      const name = names.of(code);
      if (name === undefined || codes.has(name)) continue;
      if (Intl.getCanonicalLocales(code)[0] === code) codes.set(name, code);
    }
  }
  return [...codes.values()];
}

const byName = (a: LanguageChoice, b: LanguageChoice): number => a.name.localeCompare(b.name, 'en');
const choice = (code: string): LanguageChoice => ({ code, name: languageName(code) });

export const USUAL_LANGUAGES: readonly LanguageChoice[] = USUAL.map(choice);

export const OTHER_LANGUAGES: readonly LanguageChoice[] = [
  ...currentCodes().filter((code) => !(USUAL as readonly string[]).includes(code)),
  ...Object.keys(ADDED),
]
  .map(choice)
  .sort(byName);

const OFFERED = new Set([...USUAL_LANGUAGES, ...OTHER_LANGUAGES].map(({ code }) => code));

/**
 * A stored value the list does not have, to be offered beside it.
 *
 * An import may hold `en-US` or "English". Without this the dropdown would
 * have nothing selected, and a save that touched something else would erase it.
 */
export function unlistedLanguage(stored: string): LanguageChoice | null {
  return stored.trim() === '' || OFFERED.has(stored) ? null : choice(stored);
}

export interface LanguageChoices {
  usual: readonly LanguageChoice[];
  others: readonly LanguageChoice[];
  unlisted: LanguageChoice | null;
}

/** Everything a dropdown of languages shows, for the value it starts with. */
export function languageChoices(stored: unknown): LanguageChoices {
  return {
    usual: USUAL_LANGUAGES,
    others: OTHER_LANGUAGES,
    unlisted: typeof stored === 'string' ? unlistedLanguage(stored) : null,
  };
}
