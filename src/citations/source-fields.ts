/**
 * Which fields of the source form a type of source uses.
 *
 * This only decides what the form shows first. It never decides what is saved:
 * the form hides a field, it does not remove it, and a field that holds
 * something is always shown whatever the type. The citation style prints nearly
 * every field for nearly every type, so a hidden value would be a hidden part
 * of a footnote.
 */
import type { SourceType } from './csl.js';

/** Shown for every type. */
export const COMMON_SOURCE_FIELDS = [
  'title',
  'titleOriginal',
  'language',
  'authors',
  'issued',
  'url',
  'note',
] as const;

/** Every other field of the form, in the order it shows them. */
export const OPTIONAL_SOURCE_FIELDS = [
  'summary',
  'editors',
  'translators',
  'containerTitle',
  'collectionTitle',
  'publisher',
  'publisherPlace',
  'volume',
  'issue',
  'page',
  'edition',
  'genre',
  'medium',
  'archive',
  'archiveLocation',
  'callNumber',
  'accessed',
  'doi',
  'isbn',
] as const;

export type OptionalSourceField = (typeof OPTIONAL_SOURCE_FIELDS)[number];

const ARCHIVAL = ['archive', 'archiveLocation', 'callNumber'] as const;

const FIELDS: Readonly<Record<SourceType, readonly OptionalSourceField[]>> = {
  book: [
    'editors',
    'translators',
    'collectionTitle',
    'publisher',
    'publisherPlace',
    'volume',
    'edition',
    'isbn',
  ],
  chapter: [
    'editors',
    'translators',
    'containerTitle',
    'publisher',
    'publisherPlace',
    'page',
    'edition',
    'isbn',
  ],
  'article-journal': ['containerTitle', 'volume', 'issue', 'page', 'doi'],
  'article-magazine': ['containerTitle', 'page'],
  'article-newspaper': ['containerTitle', 'edition', 'page'],
  manuscript: ['genre', ...ARCHIVAL],
  personal_communication: ['genre', ...ARCHIVAL],
  interview: ['genre', 'medium', ...ARCHIVAL],
  thesis: ['publisher', 'genre', 'archive'],
  report: ['publisher', 'publisherPlace', 'collectionTitle', 'page', 'genre'],
  'paper-conference': ['editors', 'containerTitle', 'publisher', 'publisherPlace', 'page'],
  speech: ['containerTitle', 'publisherPlace', 'genre'],
  'entry-encyclopedia': [
    'editors',
    'containerTitle',
    'publisher',
    'publisherPlace',
    'volume',
    'page',
    'edition',
  ],
  map: ['publisher', 'publisherPlace', 'genre', ...ARCHIVAL],
  motion_picture: ['publisher', 'publisherPlace', 'medium'],
  broadcast: ['containerTitle', 'publisher', 'medium'],
  webpage: ['containerTitle', 'publisher', 'accessed'],
  document: ['publisher', 'publisherPlace', 'page', 'genre', ...ARCHIVAL],
};

export function sourceFieldsFor(type: SourceType): readonly OptionalSourceField[] {
  return FIELDS[type];
}

/** What a field is called where its general name does not fit the type. */
const NAMES: Readonly<
  Partial<Record<SourceType, Partial<Record<OptionalSourceField | 'authors', string>>>>
> = {
  chapter: { containerTitle: 'Title of the book', editors: 'Editors of the book' },
  'article-journal': { containerTitle: 'Journal' },
  'article-magazine': { containerTitle: 'Magazine' },
  'article-newspaper': { containerTitle: 'Newspaper' },
  personal_communication: { authors: 'Who wrote it' },
  interview: { authors: 'Who was interviewed' },
  thesis: { publisher: 'University', archive: 'Database or library' },
  report: { publisher: 'Institution' },
  'paper-conference': { containerTitle: 'Title of the proceedings' },
  speech: { authors: 'Speaker', containerTitle: 'Occasion', publisherPlace: 'Place' },
  'entry-encyclopedia': { containerTitle: 'Encyclopedia' },
  motion_picture: { authors: 'Director', publisher: 'Studio or distributor' },
  broadcast: { containerTitle: 'Programme', publisher: 'Broadcaster' },
  webpage: { containerTitle: 'Name of the website' },
};

/**
 * What the form shows for a released government record.
 *
 * Its document type and number come from its own section, and fill the
 * footnote from there, so the general boxes for them are not among these.
 */
export const GOVERNMENT_RECORD_FORM: SourceTypeForm = {
  fields: ARCHIVAL,
  names: { authors: 'Who wrote it' },
};

export interface SourceTypeForm {
  fields: readonly OptionalSourceField[];
  names: Partial<Record<OptionalSourceField | 'authors', string>>;
}

export function sourceTypeForm(type: SourceType): SourceTypeForm {
  return { fields: FIELDS[type], names: NAMES[type] ?? {} };
}
