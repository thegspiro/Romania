import { describe, expect, it } from 'vitest';
import { findUnlinkedNames, type NameRecord } from '../../src/content/section-material.js';

const record = (id: number, kind: string, title: string, ...names: string[]): NameRecord => ({
  id,
  kind,
  slug: `item-${id}`,
  title,
  names: [title, ...names],
});

const find = (text: string, records: NameRecord[], linked: number[] = []): string[] =>
  findUnlinkedNames(text, records, new Set(linked)).map((name) => `${name.text}>${name.slug}`);

describe('names in the text that are not linked yet', () => {
  it('finds a name whichever way its accents are written, and quotes the text', () => {
    const records = [record(1, 'person', 'Nicolae Ceaușescu')];
    expect(find('Then Nicolae Ceausescu spoke.', records)).toEqual(['Nicolae Ceausescu>item-1']);
    expect(find('Then Nicolae Ceaușescu spoke.', records)).toEqual(['Nicolae Ceaușescu>item-1']);
  });

  it('finds recorded other names', () => {
    expect(find('In Stalin City that year', [record(1, 'place', 'Brasov', 'Stalin City')])).toEqual(
      ['Stalin City>item-1'],
    );
  });

  it('matches whole words with their capitals', () => {
    const records = [record(1, 'organization', 'Front')];
    expect(find('the front door, Frontline, and Frontul', records)).toEqual([]);
    expect(find('the Front, at last', records)).toEqual(['Front>item-1']);
  });

  it('offers the longest name where two overlap', () => {
    const records = [record(1, 'place', 'Timisoara'), record(2, 'event', 'Timisoara Uprising')];
    expect(find('The Timisoara Uprising began.', records)).toEqual(['Timisoara Uprising>item-2']);
    expect(find('The Timisoara Uprising began in Timisoara.', records)).toEqual([
      'Timisoara Uprising>item-2',
      'Timisoara>item-1',
    ]);
  });

  it('says which of the same words it means', () => {
    const records = [record(1, 'place', 'York'), record(2, 'place', 'New York')];
    const text = 'New York was discussed before York.';
    expect(findUnlinkedNames(text, records, new Set()).map(({ slug, at }) => [slug, at])).toEqual([
      ['item-2', 0],
      ['item-1', text.lastIndexOf('York')],
    ]);
  });

  it('ignores names inside references, code and link addresses', () => {
    const records = [record(1, 'person', 'Maria Doe')];
    expect(find('[[person:x|Maria Doe]] `Maria Doe` [a](/Maria Doe)', records)).toEqual([]);
  });

  it('leaves out what the section already links, and very short names', () => {
    const records = [record(1, 'person', 'Maria Doe'), record(2, 'place', 'Iza')];
    expect(find('Maria Doe in Iza', records, [1])).toEqual([]);
  });

  it('offers both records when two share a name', () => {
    const records = [record(1, 'person', 'Ion Popescu'), record(2, 'person', 'Ion Popescu')];
    expect(find('Ion Popescu said so.', records)).toHaveLength(2);
  });
});
