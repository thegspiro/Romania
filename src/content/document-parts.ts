/**
 * The front and back matter of a compiled document.
 *
 * Each part has a switch. The switches kept here are the usual choice; an
 * export starts from them and may change them for that one file. Switching a
 * part off never touches its text.
 *
 * A part belongs to the manuscript and is exactly as visible as it is. What
 * its text *names* is another matter: `assembleDocument` puts every part
 * through the same reference rewrite as a chapter, for the build's viewer.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import type { ManuscriptRecord } from './manuscripts.js';

/** In the order they are printed, with the chapters before `bibliography`. */
export const PARTS = [
  'title_page',
  'copyright',
  'committee',
  'abstract',
  'dedication',
  'acknowledgments',
  'contents',
  'tables',
  'figures',
  'abbreviations',
  'translation_note',
  'bibliography',
  'vita',
] as const;
export type Part = (typeof PARTS)[number];

export function isPart(value: unknown): value is Part {
  return typeof value === 'string' && (PARTS as readonly string[]).includes(value);
}

/** The heading each is printed under, and its name in the list of switches. */
export const PART_LABELS: Readonly<Record<Part, string>> = Object.freeze({
  title_page: 'Title page',
  copyright: 'Copyright page',
  committee: 'Committee approval page',
  abstract: 'Abstract',
  dedication: 'Dedication',
  acknowledgments: 'Acknowledgments',
  contents: 'Contents',
  tables: 'List of tables',
  figures: 'List of figures',
  abbreviations: 'Abbreviations',
  translation_note: 'Note on Translation and Spelling',
  bibliography: 'Bibliography',
  vita: 'Vita',
});

/** Parts whose text is kept in `manuscript_part`. */
export const STORED_PARTS = [
  'committee',
  'dedication',
  'abbreviations',
  'translation_note',
  'vita',
] as const;
export type StoredPart = (typeof STORED_PARTS)[number];

export interface PartRecord {
  part: Part;
  isOn: boolean;
  /** The author's text, or null when there is none or the part is made for them. */
  body: string | null;
}

/** Every part, in printing order, with the defaults for any never touched. */
export async function listParts(
  db: Pool | PoolConnection,
  manuscript: ManuscriptRecord,
): Promise<PartRecord[]> {
  const rows = await queryRows<
    RowDataPacket & { part: Part; is_on: number; body_markdown: string | null }
  >(db, 'SELECT part, is_on, body_markdown FROM manuscript_part WHERE manuscript_item_id = ?', [
    manuscript.id,
  ]);
  const stored = new Map(rows.map((row) => [row.part, row]));

  return PARTS.map((part) => {
    const row = stored.get(part);
    const body =
      part === 'abstract'
        ? manuscript.abstractMarkdown
        : part === 'acknowledgments'
          ? manuscript.acknowledgementsMarkdown
          : (row?.body_markdown ?? null);
    return {
      part,
      isOn: row === undefined || row.is_on === 1,
      body: body === null || body.trim() === '' ? null : body,
    };
  });
}

/** What the outline says about a part beside its switch. */
export type PartState = 'written' | 'automatic' | 'empty';

export function partState(record: PartRecord, manuscript: ManuscriptRecord): PartState {
  switch (record.part) {
    case 'title_page':
    case 'contents':
    case 'tables':
    case 'figures':
    case 'bibliography':
      return 'automatic';
    case 'copyright':
      return manuscript.authorName === null ? 'empty' : 'automatic';
    default:
      return record.body === null ? 'empty' : 'written';
  }
}

/** Sets the usual choice: every part, and every switchable piece of the outline. */
export async function saveSwitches(
  connection: PoolConnection,
  manuscriptId: number,
  on: ReadonlySet<Part>,
  sections: ReadonlyMap<number, boolean>,
): Promise<void> {
  await execute(
    connection,
    `INSERT INTO manuscript_part (manuscript_item_id, part, is_on)
     VALUES ${PARTS.map(() => '(?, ?, ?)').join(', ')} AS given
     ON DUPLICATE KEY UPDATE is_on = given.is_on`,
    PARTS.flatMap((part) => [manuscriptId, part, on.has(part) ? 1 : 0]),
  );
  for (const [sectionId, isOn] of sections) {
    await execute(
      connection,
      'UPDATE manuscript_section SET is_on = ? WHERE id = ? AND manuscript_item_id = ?',
      [isOn ? 1 : 0, sectionId, manuscriptId],
    );
  }
}

/** Stores the text of the parts written in the settings. Leaves the switches alone. */
export async function savePartTexts(
  db: Pool | PoolConnection,
  manuscriptId: number,
  texts: Readonly<Partial<Record<StoredPart, string>>>,
): Promise<void> {
  for (const part of STORED_PARTS) {
    const body = texts[part];
    if (body === undefined) continue;
    await execute(
      db,
      `INSERT INTO manuscript_part (manuscript_item_id, part, body_markdown)
       VALUES (?, ?, ?) AS given
       ON DUPLICATE KEY UPDATE body_markdown = given.body_markdown`,
      [manuscriptId, part, body.trim() === '' ? null : body],
    );
  }
}

// --- Printing --------------------------------------------------------------

/**
 * Starts a part of the document.
 *
 * `worker/filters/layout.lua` reads these and gives each what it needs in the
 * format being made: a page of its own, roman page numbers, a contents list.
 * Everything up to the next marker belongs to the part. A marker is an empty
 * block and not a wrapper, so that an unclosed fence in somebody's text cannot
 * swallow the parts that follow.
 */
export function partMarker(
  name: Part | 'front_section' | 'main' | 'appendix' | 'back_section',
  attributes: Readonly<Record<string, string | number>> = {},
): string {
  const extra = Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${value}"`)
    .join('');
  return `::: {.dsp-part name="${name}"${extra}}\n:::`;
}

/**
 * One line of somebody's name or title, on a line of its own.
 *
 * "1989. A Year" and "(1) First" would open a list there, and a few other
 * beginnings something else. Emphasis in a title still works.
 */
export function standaloneLine(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(\(?[\p{L}\d#@]+)([.)])(?=\s|$)/u, '$1\\$2')
    .replace(/^(?=[#>|:~+=<%-]|\*\s)/, '\\');
}

function styled(style: string, line: string): string {
  return `::: {.dsp-line .${style.toLowerCase().replace(/ /g, '-')} custom-style="${style}"}\n${standaloneLine(line)}\n:::`;
}

/** "2027-05-01" as Chicago writes it: May 1, 2027. */
export function writtenDate(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1, day)).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export function titlePage(manuscript: ManuscriptRecord): string {
  const lines: [string, string | null][] = [
    ['Title', manuscript.title],
    ['Subtitle', manuscript.subtitle],
    ['Author', manuscript.authorName],
    ['Degree', manuscript.degree],
    ['Institution', manuscript.institution],
    ['Date', manuscript.submittedOn === null ? null : writtenDate(manuscript.submittedOn)],
  ];
  return lines
    .filter((line): line is [string, string] => line[1] !== null && line[1].trim() !== '')
    .map(([style, line]) => styled(style, line))
    .join('\n\n');
}

/** Null without an author: a copyright page that names nobody says nothing. */
export function copyrightPage(manuscript: ManuscriptRecord, today: string): string | null {
  if (manuscript.authorName === null) return null;
  const year = (manuscript.submittedOn ?? today).slice(0, 4);
  return `© ${year} ${standaloneLine(manuscript.authorName)}\n\nAll rights reserved`;
}

/**
 * One committee member per line, each printed under a line to sign on.
 *
 * `rewrite` is what every other text of the author's goes through: a line may
 * hold a reference or a mark, and what the reader may not see is withheld.
 */
export function committeePage(
  manuscript: ManuscriptRecord,
  body: string,
  rewrite: (line: string) => string,
): string {
  const members = body
    .split(/\r?\n/)
    .map((line) => rewrite(line.replace(/^\s*[-*]\s+/, '')).trim())
    .filter((line) => line !== '');
  return [
    styled('Title', manuscript.title),
    ...(manuscript.authorName === null ? [] : [styled('Author', manuscript.authorName)]),
    'Approved by the dissertation committee:',
    ...members.map((member) => styled('Signature', member)),
  ].join('\n\n');
}
