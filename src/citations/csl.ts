/**
 * CSL-JSON: the bibliographic record's storage format.
 *
 * Sources are stored as CSL-JSON because it is the interchange format that
 * Zotero, Pandoc and citeproc all speak. Keeping the authoritative record in
 * that shape means citations render from the same data that will later be
 * handed to Pandoc for PDF, DOCX or LaTeX output, with no lossy conversion in
 * between and no second definition of "what a source is".
 */
import { z } from 'zod';

/**
 * Source types offered in the admin form.
 *
 * These are CSL item types, chosen for historical research. CSL defines many
 * more; add to this list rather than inventing local type names, because the
 * style file only knows CSL's vocabulary.
 */
export const SOURCE_TYPES = [
  { value: 'book', label: 'Book' },
  { value: 'chapter', label: 'Book chapter' },
  { value: 'article-journal', label: 'Journal article' },
  { value: 'article-magazine', label: 'Magazine article' },
  { value: 'article-newspaper', label: 'Newspaper article' },
  { value: 'manuscript', label: 'Archival document / manuscript' },
  { value: 'personal_communication', label: 'Letter / personal communication' },
  { value: 'interview', label: 'Interview' },
  { value: 'thesis', label: 'Thesis or dissertation' },
  { value: 'report', label: 'Report' },
  { value: 'paper-conference', label: 'Conference paper' },
  { value: 'speech', label: 'Speech or lecture' },
  { value: 'entry-encyclopedia', label: 'Encyclopedia entry' },
  { value: 'map', label: 'Map' },
  { value: 'motion_picture', label: 'Film' },
  { value: 'broadcast', label: 'Broadcast' },
  { value: 'webpage', label: 'Web page' },
  { value: 'document', label: 'Other document' },
] as const;

export type SourceType = (typeof SOURCE_TYPES)[number]['value'];

const SOURCE_TYPE_VALUES = SOURCE_TYPES.map((entry) => entry.value);

export function isSourceType(value: unknown): value is SourceType {
  return typeof value === 'string' && SOURCE_TYPE_VALUES.includes(value as SourceType);
}

export function sourceTypeLabel(value: string): string {
  return SOURCE_TYPES.find((entry) => entry.value === value)?.label ?? value;
}

// --- Schema ----------------------------------------------------------------

const CslNameSchema = z
  .object({
    family: z.string().optional(),
    given: z.string().optional(),
    /** Used for organizations and mononyms, which have no family/given split. */
    literal: z.string().optional(),
    /** "de" in "Charles de Gaulle", "van" in "Ludwig van Beethoven". */
    'dropping-particle': z.string().optional(),
    'non-dropping-particle': z.string().optional(),
    suffix: z.string().optional(),
  })
  // Keeps the parts of a name this application has no field for, for the same
  // reason the item schema does: stripped here, they vanish from citations.
  .loose()
  .refine(
    (name) => name.literal !== undefined || name.family !== undefined || name.given !== undefined,
    'a name must have at least one of literal, family or given',
  );

export type CslName = z.infer<typeof CslNameSchema>;

const CslDateSchema = z.object({
  'date-parts': z.array(z.array(z.number().int())).optional(),
  /** Free text for dates CSL cannot express, e.g. "n.d." or "c. 1943". */
  literal: z.string().optional(),
  circa: z.boolean().optional(),
});

export type CslDate = z.infer<typeof CslDateSchema>;

/**
 * The stored CSL item.
 *
 * `.loose()` keeps fields this application does not model but a Zotero import
 * may carry: dropping them on read then writing back would quietly destroy
 * data the operator imported.
 */
export const CslItemSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    title: z.string().optional(),
    'container-title': z.string().optional(),
    'collection-title': z.string().optional(),
    author: z.array(CslNameSchema).optional(),
    editor: z.array(CslNameSchema).optional(),
    translator: z.array(CslNameSchema).optional(),
    recipient: z.array(CslNameSchema).optional(),
    publisher: z.string().optional(),
    'publisher-place': z.string().optional(),
    volume: z.string().optional(),
    issue: z.string().optional(),
    page: z.string().optional(),
    edition: z.string().optional(),
    genre: z.string().optional(),
    medium: z.string().optional(),
    issued: CslDateSchema.optional(),
    accessed: CslDateSchema.optional(),
    archive: z.string().optional(),
    archive_location: z.string().optional(),
    'call-number': z.string().optional(),
    URL: z.string().optional(),
    DOI: z.string().optional(),
    ISBN: z.string().optional(),
    language: z.string().optional(),
    note: z.string().optional(),
  })
  .loose();

export type CslItem = z.infer<typeof CslItemSchema>;

// --- Creator parsing -------------------------------------------------------

/**
 * Parses creators typed one per line.
 *
 * "Ionescu, Maria"                -> { family: 'Ionescu', given: 'Maria' }
 * "Ministry of the Interior"      -> { literal: 'Ministry of the Interior' }
 *
 * A line without a comma becomes a literal name rather than being split on
 * whitespace: guessing which word is the surname is wrong often enough with
 * Romanian, Hungarian and institutional names to be worth refusing to guess.
 */
export function parseCreators(input: string): CslName[] {
  return input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const separator = line.indexOf(',');
      if (separator === -1) return { literal: line };

      const family = line.slice(0, separator).trim();
      const given = line.slice(separator + 1).trim();
      if (family === '') return { literal: given === '' ? line : given };
      if (given === '') return { family };
      return { family, given };
    });
}

/**
 * Renders creators back into the one-per-line form used by the form.
 *
 * Each line says what `parseCreators` has to make of it again. A surname alone
 * keeps its comma, or it would come back as an organization; an organization
 * with a comma in its name starts with one, or it would come back as a person.
 */
export function formatCreators(names: readonly CslName[] | undefined): string {
  if (names === undefined) return '';
  return names
    .map((name) => {
      if (name.literal !== undefined) {
        return name.literal.includes(',') ? `, ${name.literal}` : name.literal;
      }
      if (name.family !== undefined) return `${name.family}, ${name.given ?? ''}`.trim();
      return name.given ?? '';
    })
    .filter((line) => line !== '')
    .join('\n');
}

/** Human-readable creator list for listings, e.g. "Ionescu, Popescu". */
export function creatorSummary(names: readonly CslName[] | undefined): string {
  if (names === undefined || names.length === 0) return '';
  const surnames = names.map((name) => name.family ?? name.literal ?? name.given ?? '');
  if (surnames.length <= 2) return surnames.filter((entry) => entry !== '').join(' and ');
  return `${surnames[0] ?? ''} et al.`;
}

/** "Tismaneanu, 2003", or whichever half is known. */
export function sourceByline(csl: CslItem, year: number | null): string {
  const who = creatorSummary(csl.author ?? csl.editor);
  return [who, year === null ? '' : String(year)].filter((part) => part !== '').join(', ');
}

// --- Dates -----------------------------------------------------------------

const NUMERIC_DATE = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/;

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

const DAY_MONTH_YEAR = /^(?:(\d{1,2})\s+)?([a-z]{3,9})\.?,?\s+(\d{4})$/i;
const MONTH_DAY_YEAR = /^([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/i;

/** 12 for "December", "Dec" and "Dec."; undefined for any other word. */
function monthNumber(word: string): number | undefined {
  const typed = word.toLowerCase();
  if (typed === 'sept') return 9;
  const index = MONTHS.findIndex(
    (month) => month === typed || (typed.length === 3 && month.startsWith(typed)),
  );
  return index === -1 ? undefined : index + 1;
}

/** "25 December 1989" and "December 25, 1989" as 1989-12-25; "December 1989" as 1989-12. */
function writtenDate(input: string): string | undefined {
  const dayFirst = DAY_MONTH_YEAR.exec(input);
  const monthFirst = dayFirst === null ? MONTH_DAY_YEAR.exec(input) : null;
  const [day, word, year] =
    dayFirst !== null
      ? [dayFirst[1], dayFirst[2], dayFirst[3]]
      : [monthFirst?.[2], monthFirst?.[1], monthFirst?.[3]];
  const month = word === undefined ? undefined : monthNumber(word);
  if (month === undefined || year === undefined) return undefined;
  return [year, month, day].filter((part) => part !== undefined).join('-');
}

/**
 * Parses a date entered as YYYY, YYYY-MM or YYYY-MM-DD, or with the month
 * written out in English.
 *
 * Anything else is preserved verbatim as a CSL literal date, because
 * historical sources are routinely dated "n.d.", "c. 1943" or
 * "before March 1945" and discarding that is worse than not structuring it.
 */
export function parseCslDate(input: string): CslDate | undefined {
  const trimmed = input.trim();
  if (trimmed === '') return undefined;

  const match = NUMERIC_DATE.exec(writtenDate(trimmed) ?? trimmed);
  if (match === null) return { literal: trimmed };

  const year = Number(match[1]);
  const month = match[2] === undefined ? undefined : Number(match[2]);
  const day = match[3] === undefined ? undefined : Number(match[3]);

  if (month !== undefined && (month < 1 || month > 12)) return { literal: trimmed };
  if (day !== undefined && (day < 1 || day > 31)) return { literal: trimmed };

  const parts: number[] = [year];
  if (month !== undefined) parts.push(month);
  if (day !== undefined) parts.push(day);

  return { 'date-parts': [parts] };
}

/** Renders a CSL date back into the form's text input. */
export function formatCslDate(date: CslDate | undefined): string {
  if (date === undefined) return '';
  if (date.literal !== undefined) return date.literal;

  const parts = date['date-parts']?.[0];
  if (parts === undefined || parts.length === 0) return '';

  return parts
    .map((part, index) => (index === 0 ? String(part) : String(part).padStart(2, '0')))
    .join('-');
}

/** The four-digit year, for sorting and filtering. Null when not structured. */
export function issuedYear(item: CslItem): number | null {
  const year = item.issued?.['date-parts']?.[0]?.[0];
  return typeof year === 'number' && Number.isInteger(year) ? year : null;
}

// --- Building --------------------------------------------------------------

export interface SourceFormInput {
  id: string;
  cslType: string;
  title: string;
  authors: string;
  editors: string;
  translators: string;
  containerTitle: string;
  collectionTitle: string;
  publisher: string;
  publisherPlace: string;
  volume: string;
  issue: string;
  page: string;
  edition: string;
  genre: string;
  medium: string;
  issued: string;
  accessed: string;
  archive: string;
  archiveLocation: string;
  callNumber: string;
  url: string;
  doi: string;
  isbn: string;
  language: string;
  note: string;
}

function optional(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalNames(value: string): CslName[] | undefined {
  const names = parseCreators(value);
  return names.length === 0 ? undefined : names;
}

/**
 * Builds the CSL-JSON record from admin form input.
 *
 * Empty fields are omitted rather than stored as empty strings: citeproc
 * treats an empty string as a present-but-blank value and can emit stray
 * punctuation for it.
 */
export function buildCslItem(input: SourceFormInput): CslItem {
  const item: CslItem = {
    id: input.id,
    type: input.cslType,
  };

  const assign = <K extends keyof CslItem>(key: K, value: CslItem[K] | undefined): void => {
    if (value !== undefined) item[key] = value;
  };

  assign('title', optional(input.title));
  assign('author', optionalNames(input.authors));
  assign('editor', optionalNames(input.editors));
  assign('translator', optionalNames(input.translators));
  assign('container-title', optional(input.containerTitle));
  assign('collection-title', optional(input.collectionTitle));
  assign('publisher', optional(input.publisher));
  assign('publisher-place', optional(input.publisherPlace));
  assign('volume', optional(input.volume));
  assign('issue', optional(input.issue));
  assign('page', optional(input.page));
  assign('edition', optional(input.edition));
  assign('genre', optional(input.genre));
  assign('medium', optional(input.medium));
  assign('archive', optional(input.archive));
  assign('archive_location', optional(input.archiveLocation));
  assign('call-number', optional(input.callNumber));
  assign('URL', optional(input.url));
  assign('DOI', optional(input.doi));
  assign('ISBN', optional(input.isbn));
  assign('language', optional(input.language));
  assign('note', optional(input.note));

  const issued = parseCslDate(input.issued);
  if (issued !== undefined) item.issued = issued;

  const accessed = parseCslDate(input.accessed);
  if (accessed !== undefined) item.accessed = accessed;

  return item;
}

/** Every CSL variable the source form can set, and so can also clear. */
const FORM_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'type',
  'title',
  'author',
  'editor',
  'translator',
  'container-title',
  'collection-title',
  'publisher',
  'publisher-place',
  'volume',
  'issue',
  'page',
  'edition',
  'genre',
  'medium',
  'archive',
  'archive_location',
  'call-number',
  'URL',
  'DOI',
  'ISBN',
  'language',
  'note',
  'issued',
  'accessed',
]);

/** Keeps the full stored name behind every line the operator left as it was. */
function carryNames(
  edited: CslName[] | undefined,
  stored: readonly CslName[] | undefined,
): CslName[] | undefined {
  if (edited === undefined || stored === undefined) return edited;
  const remaining = [...stored];
  // The stored line goes through the form's own parser before it is compared:
  // "Archives,Bucharest" comes back as "Archives, Bucharest" untouched.
  const asSubmitted = (name: CslName): string =>
    formatCreators(parseCreators(formatCreators([name])));
  return edited.map((name) => {
    const line = formatCreators([name]);
    // "Ionescu," is how the form says that a name is a surname. It prints like
    // the stored "Ionescu", so what the form makes of each has to agree too.
    const isSurname = (value: CslName | undefined): boolean =>
      value?.family !== undefined && value.given === undefined;
    const readsTheSame = (candidate: CslName): boolean =>
      candidate.literal === undefined ||
      isSurname(parseCreators(formatCreators([candidate]))[0]) === isSurname(name);
    const index = remaining.findIndex(
      (candidate) => asSubmitted(candidate) === line && readsTheSame(candidate),
    );
    return index === -1 ? name : remaining.splice(index, 1)[0]!;
  });
}

/**
 * Carries across a form save whatever the form could not show.
 *
 * An imported record holds more than the editor has inputs for: an original
 * date, a series number, a report number, the particle in "de Gaulle", the end
 * of a date range, "circa". Rebuilding the record from the form alone erased
 * all of it on any save, including one that changed nothing.
 *
 * A variable with no input is kept as stored. A date or a name is kept when
 * the form still says what the stored value displays as; edited, the
 * operator's version wins. A field the form shows and the operator emptied
 * stays empty.
 */
export function carryUneditedCsl(built: CslItem, stored: CslItem): CslItem {
  const merged: CslItem = { ...built };

  for (const [key, value] of Object.entries(stored)) {
    if (!FORM_FIELDS.has(key)) merged[key] = value;
  }

  for (const key of ['issued', 'accessed'] as const) {
    const edited = built[key];
    if (edited !== undefined && formatCslDate(edited) === formatCslDate(stored[key])) {
      merged[key] = stored[key];
    }
  }

  for (const key of ['author', 'editor', 'translator'] as const) {
    const names = carryNames(built[key], stored[key]);
    if (names !== undefined) merged[key] = names;
  }

  return merged;
}

/** Reads a stored JSON column back into a validated CSL item. */
export function parseStoredCslItem(raw: unknown): CslItem {
  const value = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  return CslItemSchema.parse(value);
}

// --- What a citation still lacks -------------------------------------------

type Needed = readonly [name: string, has: (item: CslItem) => boolean];

const filled = (value: string | undefined): boolean => value !== undefined && value.trim() !== '';
const TITLE: Needed = ['title', (item) => filled(item.title)];
const WRITER: Needed = [
  'author or editor',
  (item) => (item.author?.length ?? 0) + (item.editor?.length ?? 0) > 0,
];
const DATE: Needed = ['year', (item) => formatCslDate(item.issued) !== ''];
const PUBLISHER: Needed = ['publisher', (item) => filled(item.publisher)];
const PLACE: Needed = ['place of publication', (item) => filled(item['publisher-place'])];
const inside = (name: string): Needed => [name, (item) => filled(item['container-title'])];

/** What Chicago's 17th edition prints for each type. Others need only the first two. */
const NEEDED: Readonly<Partial<Record<string, readonly Needed[]>>> = {
  book: [TITLE, WRITER, DATE, PUBLISHER, PLACE],
  chapter: [TITLE, WRITER, inside('title of the book'), DATE, PUBLISHER, PLACE],
  'article-journal': [
    TITLE,
    WRITER,
    inside('name of the journal'),
    ['volume or issue', (item) => filled(item.volume) || filled(item.issue)],
    DATE,
  ],
  'article-magazine': [TITLE, inside('name of the magazine'), DATE],
  'article-newspaper': [TITLE, inside('name of the newspaper'), DATE],
  manuscript: [TITLE, DATE, ['archive', (item) => filled(item.archive)]],
  personal_communication: [['who wrote it', (item) => (item.author?.length ?? 0) > 0], DATE],
  interview: [['who was interviewed', (item) => (item.author?.length ?? 0) > 0], DATE],
  thesis: [TITLE, WRITER, ['university', (item) => filled(item.publisher)], DATE],
  report: [TITLE, PUBLISHER, DATE],
  'entry-encyclopedia': [TITLE, inside('title of the encyclopedia')],
  webpage: [
    TITLE,
    ['address', (item) => filled(item.URL)],
    [
      'date, or the day you read it',
      (item) => formatCslDate(item.issued) !== '' || formatCslDate(item.accessed) !== '',
    ],
  ],
};

/** The details a full footnote would print and this record does not have. */
export function missingDetails(item: CslItem): string[] {
  return (NEEDED[item.type] ?? [TITLE, DATE]).filter(([, has]) => !has(item)).map(([name]) => name);
}

/** Types cited by the page. The others are short, or have none. */
const PAGED: ReadonlySet<string> = new Set([
  'book',
  'chapter',
  'article-journal',
  'thesis',
  'report',
  'paper-conference',
]);

export function isCitedByPage(type: string): boolean {
  return PAGED.has(type);
}
