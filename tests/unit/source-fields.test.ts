/** The source form shows part of its fields. None of them may be lost to it. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SOURCE_TYPES } from '../../src/citations/csl.js';
import {
  COMMON_SOURCE_FIELDS,
  OPTIONAL_SOURCE_FIELDS,
  sourceTypeForm,
} from '../../src/citations/source-fields.js';

const template = readFileSync(
  path.resolve(import.meta.dirname, '../../src/views/admin/sources/form.njk'),
  'utf8',
);

/** The form's own fields, without the government record, which folds by itself. */
const inForm = [
  ...template.matchAll(/\{\{ (?:field|area|people)\('(\w+)', '[^']*', values/g),
  ...template.matchAll(/<input type="text" id="(title)"/g),
  ...template.matchAll(/ui\.languageField\('(\w+)'/g),
].map((match) => String(match[1]));

/** What a full footnote is checked for, as the form names it. See NEEDED in csl.ts. */
const PRINTED: Record<string, string[]> = {
  book: ['publisher', 'publisherPlace'],
  chapter: ['containerTitle', 'publisher', 'publisherPlace'],
  'article-journal': ['containerTitle', 'volume', 'issue'],
  'article-magazine': ['containerTitle'],
  'article-newspaper': ['containerTitle'],
  manuscript: ['archive'],
  thesis: ['publisher'],
  report: ['publisher'],
  'entry-encyclopedia': ['containerTitle'],
  webpage: ['accessed'],
};

describe('fields of the source form', () => {
  it('knows every field, and no field the form does not have', () => {
    expect([...COMMON_SOURCE_FIELDS, ...OPTIONAL_SOURCE_FIELDS].sort()).toEqual(
      [...new Set(inForm)].sort(),
    );
  });

  it.each(SOURCE_TYPES)('shows what a footnote needs for: $label', ({ value }) => {
    const { fields, names } = sourceTypeForm(value);
    expect(fields).toEqual(expect.arrayContaining(PRINTED[value] ?? []));
    // A name for a field that stays hidden would be a mistake in the table.
    for (const named of Object.keys(names)) {
      expect([...fields, 'authors']).toContain(named);
    }
  });
});
