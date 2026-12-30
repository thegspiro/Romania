import { describe, expect, it } from 'vitest';
import {
  buildCslItem,
  carryUneditedCsl,
  creatorSummary,
  formatCreators,
  formatCslDate,
  isSourceType,
  issuedYear,
  parseCreators,
  parseCslDate,
  parseStoredCslItem,
  type CslItem,
  type SourceFormInput,
} from '../../src/citations/csl.js';

function form(overrides: Partial<SourceFormInput> = {}): SourceFormInput {
  return {
    id: 'test-source',
    cslType: 'book',
    title: 'A Title',
    authors: '',
    editors: '',
    translators: '',
    containerTitle: '',
    collectionTitle: '',
    publisher: '',
    publisherPlace: '',
    volume: '',
    issue: '',
    page: '',
    edition: '',
    genre: '',
    medium: '',
    issued: '',
    accessed: '',
    archive: '',
    archiveLocation: '',
    callNumber: '',
    url: '',
    doi: '',
    isbn: '',
    language: '',
    note: '',
    ...overrides,
  };
}

describe('parseCreators', () => {
  it('splits "Family, Given"', () => {
    expect(parseCreators('Ionescu, Maria')).toEqual([{ family: 'Ionescu', given: 'Maria' }]);
  });

  it('treats a line without a comma as a literal name', () => {
    // Guessing which word is the surname is wrong often enough with Romanian,
    // Hungarian and institutional names that the code refuses to guess.
    expect(parseCreators('Ministerul de Interne')).toEqual([{ literal: 'Ministerul de Interne' }]);
  });

  it('reads one creator per line and ignores blanks', () => {
    expect(parseCreators('Ionescu, Maria\n\n  Popescu, Andrei  \n')).toEqual([
      { family: 'Ionescu', given: 'Maria' },
      { family: 'Popescu', given: 'Andrei' },
    ]);
  });

  it('handles a surname with no given name', () => {
    expect(parseCreators('Ionescu,')).toEqual([{ family: 'Ionescu' }]);
  });

  it('round-trips through formatCreators', () => {
    const text = 'Ionescu, Maria\nMinisterul de Interne';
    expect(formatCreators(parseCreators(text))).toBe(text);
  });

  it.each([
    [{ family: 'Ionescu' }, 'Ionescu,'],
    [{ literal: 'Ministry of Culture, Bucharest' }, ', Ministry of Culture, Bucharest'],
  ])('writes a line that is read back as the same kind of name: %j', (name, line) => {
    expect(formatCreators([name])).toBe(line);
    expect(parseCreators(line)).toEqual([name]);
  });
});

describe('creatorSummary', () => {
  it('joins one or two names', () => {
    expect(creatorSummary([{ family: 'Ionescu' }])).toBe('Ionescu');
    expect(creatorSummary([{ family: 'Ionescu' }, { family: 'Popescu' }])).toBe(
      'Ionescu and Popescu',
    );
  });

  it('abbreviates three or more', () => {
    expect(
      creatorSummary([{ family: 'Ionescu' }, { family: 'Popescu' }, { family: 'Smith' }]),
    ).toBe('Ionescu et al.');
  });

  it('is empty for no creators', () => {
    expect(creatorSummary(undefined)).toBe('');
    expect(creatorSummary([])).toBe('');
  });
});

describe('parseCslDate', () => {
  it.each([
    ['December 1989', [1989, 12]],
    ['january 1990', [1990, 1]],
    ['22 December 1989', [1989, 12, 22]],
    ['December 22, 1989', [1989, 12, 22]],
    ['3 Sept. 1947', [1947, 9, 3]],
    ['May 1989', [1989, 5]],
  ])('reads a month written out: %s', (typed, parts) => {
    expect(parseCslDate(typed)).toEqual({ 'date-parts': [parts] });
  });

  it.each(['Spring 1989', 'c. May 1989', 'Mayo 1989', '45 May 1989', 'December 1989?'])(
    'keeps what is not quite a date as it was typed: %s',
    (typed) => {
      expect(parseCslDate(typed)).toEqual({ literal: typed });
    },
  );

  it('parses year, year-month and full dates', () => {
    expect(parseCslDate('1998')).toEqual({ 'date-parts': [[1998]] });
    expect(parseCslDate('1998-06')).toEqual({ 'date-parts': [[1998, 6]] });
    expect(parseCslDate('1943-06-14')).toEqual({ 'date-parts': [[1943, 6, 14]] });
  });

  it('keeps imprecise historical dates verbatim', () => {
    // Discarding "c. 1943" would lose information a historian deliberately
    // recorded.
    expect(parseCslDate('c. 1943')).toEqual({ literal: 'c. 1943' });
    expect(parseCslDate('n.d.')).toEqual({ literal: 'n.d.' });
    expect(parseCslDate('before March 1945')).toEqual({ literal: 'before March 1945' });
  });

  it('rejects impossible months and days as literals', () => {
    expect(parseCslDate('1998-13')).toEqual({ literal: '1998-13' });
    expect(parseCslDate('1998-06-45')).toEqual({ literal: '1998-06-45' });
  });

  it('is undefined for empty input', () => {
    expect(parseCslDate('')).toBeUndefined();
    expect(parseCslDate('   ')).toBeUndefined();
  });

  it('round-trips through formatCslDate', () => {
    for (const text of ['1998', '1998-06', '1943-06-14', 'c. 1943']) {
      expect(formatCslDate(parseCslDate(text))).toBe(text);
    }
  });
});

describe('buildCslItem', () => {
  it('omits empty fields rather than storing blanks', () => {
    // citeproc treats an empty string as present-but-blank and emits stray
    // punctuation for it.
    const item = buildCslItem(form());
    expect(item).toEqual({ id: 'test-source', type: 'book', title: 'A Title' });
  });

  it('maps form fields onto CSL names', () => {
    const item = buildCslItem(
      form({
        authors: 'Ionescu, Maria',
        containerTitle: 'Slavic Review',
        publisherPlace: 'Bucharest',
        issued: '1998',
        callNumber: 'ANR-12-45',
      }),
    );
    expect(item['container-title']).toBe('Slavic Review');
    expect(item['publisher-place']).toBe('Bucharest');
    expect(item['call-number']).toBe('ANR-12-45');
    expect(item.author).toEqual([{ family: 'Ionescu', given: 'Maria' }]);
    expect(issuedYear(item)).toBe(1998);
  });

  it('reports no year for a literal date', () => {
    expect(issuedYear(buildCslItem(form({ issued: 'n.d.' })))).toBeNull();
  });
});

describe('parseStoredCslItem', () => {
  it('accepts a JSON string or an object', () => {
    const raw = { id: 'x', type: 'book', title: 'T' };
    expect(parseStoredCslItem(JSON.stringify(raw))).toMatchObject(raw);
    expect(parseStoredCslItem(raw)).toMatchObject(raw);
  });

  it('preserves fields the application does not model', () => {
    // A Zotero import may carry extra CSL fields; dropping them on read and
    // writing back would quietly destroy the operator's data.
    const stored = { id: 'x', type: 'book', 'original-date': { 'date-parts': [[1930]] } };
    expect(parseStoredCslItem(stored)['original-date']).toEqual({ 'date-parts': [[1930]] });
  });

  it('rejects a record with no id or type', () => {
    expect(() => parseStoredCslItem({ title: 'T' })).toThrow();
  });
});

describe('carryUneditedCsl', () => {
  const stored = parseStoredCslItem({
    id: 'x',
    type: 'book',
    title: 'T',
    author: [
      { family: 'Gaulle', 'non-dropping-particle': 'de', given: 'Charles' },
      { family: 'King', given: 'Martin', suffix: 'Jr.' },
    ],
    issued: { 'date-parts': [[1940], [1944]], circa: true },
    'original-date': { 'date-parts': [[1939]] },
    'collection-number': '12',
    publisher: 'P',
  });
  const unchanged: CslItem = {
    id: 'x',
    type: 'book',
    title: 'T',
    author: parseCreators(formatCreators(stored.author)),
    issued: parseCslDate(formatCslDate(stored.issued))!,
    publisher: 'P',
  };

  it('takes a comma after a single name for a surname', () => {
    const record = { id: 'x', type: 'book', title: 'T', author: [{ literal: 'Ionescu' }] };
    const save = (typed: string) =>
      carryUneditedCsl({ ...record, author: parseCreators(typed) }, record).author;
    expect(save('Ionescu,')).toEqual([{ family: 'Ionescu' }]);
    expect(save('Ionescu')).toEqual([{ literal: 'Ionescu' }]);
  });

  it.each(['Archives,', ',Archives,', ', Archives', 'A, B, C,'])(
    'leaves the commas an imported name already had: %s',
    (literal) => {
      const record = { id: 'x', type: 'book', title: 'T', author: [{ literal }] };
      const author = parseCreators(formatCreators(record.author));
      expect(carryUneditedCsl({ ...record, author }, record).author).toEqual([{ literal }]);
    },
  );

  it('takes a comma out of an imported name when the author does', () => {
    const record = { id: 'x', type: 'book', title: 'T', author: [{ literal: 'Archives,' }] };
    const author = parseCreators('Archives');
    expect(carryUneditedCsl({ ...record, author }, record).author).toEqual(author);
  });

  it('reads every part of a name back', () => {
    expect(stored.author?.[0]).toMatchObject({ 'non-dropping-particle': 'de' });
    expect(stored.author?.[1]).toMatchObject({ suffix: 'Jr.' });
  });

  it('gives back the stored record when nothing was edited', () => {
    expect(carryUneditedCsl(unchanged, stored)).toEqual(stored);
  });

  it('lets an edited date and name win, keeping the untouched name whole', () => {
    const merged = carryUneditedCsl(
      {
        ...unchanged,
        issued: parseCslDate('1941')!,
        author: parseCreators('King, Martin\nPop, Ion'),
      },
      stored,
    );
    expect(merged.issued).toEqual({ 'date-parts': [[1941]] });
    expect(merged.author).toEqual([
      { family: 'King', given: 'Martin', suffix: 'Jr.' },
      { family: 'Pop', given: 'Ion' },
    ]);
  });

  it('keeps an organization whose comma the form spaces differently', () => {
    const archive = parseStoredCslItem({
      id: 'x',
      type: 'book',
      author: [{ literal: 'Archives,Bucharest' }],
    });
    const saved: CslItem = {
      id: 'x',
      type: 'book',
      author: parseCreators(formatCreators(archive.author)),
    };
    expect(carryUneditedCsl(saved, archive).author).toEqual([{ literal: 'Archives,Bucharest' }]);
  });

  it('leaves a field the operator emptied empty', () => {
    const merged = carryUneditedCsl({ id: 'x', type: 'book', title: 'T' }, stored);
    expect(merged).not.toHaveProperty('publisher');
    expect(merged).not.toHaveProperty('author');
    expect(merged).not.toHaveProperty('issued');
    expect(merged['collection-number']).toBe('12');
  });
});

describe('isSourceType', () => {
  it('accepts known CSL types and rejects invented ones', () => {
    expect(isSourceType('article-journal')).toBe(true);
    expect(isSourceType('manuscript')).toBe(true);
    expect(isSourceType('not-a-type')).toBe(false);
    expect(isSourceType(42)).toBe(false);
  });
});
