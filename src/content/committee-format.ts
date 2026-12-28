/**
 * What a university asks of the copy its committee gets.
 *
 * Every university has its own guide, so these are settings and not a layout
 * somebody would have to change code for. The defaults are a common American
 * format; nothing here claims to be any particular university's.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryOne, type Pool, type PoolConnection } from '../db/pool.js';
import { PARTS, isPart, partState, type Part, type PartRecord } from './document-parts.js';
import type { ManuscriptRecord } from './manuscripts.js';

export const LINE_SPACINGS = ['double', 'one_and_a_half', 'single'] as const;
export type LineSpacing = (typeof LINE_SPACINGS)[number];

export const PAGE_NUMBER_PLACES = ['bottom_center', 'bottom_right', 'top_right'] as const;
export type PageNumberPlace = (typeof PAGE_NUMBER_PLACES)[number];

export const MARGIN_SIDES = ['top', 'right', 'bottom', 'left'] as const;
export type Margins = Record<(typeof MARGIN_SIDES)[number], number>;

/** In inches. Less leaves no room for a page number, more none for the text. */
export const MARGIN_LIMITS = { smallest: 0.75, largest: 2.5 } as const;

/** How the pages look. The worker reads this from the build's own record. */
export interface PageFormat {
  lineSpacing: LineSpacing;
  margins: Margins;
  pageNumbers: PageNumberPlace;
}

export interface CommitteeFormat extends PageFormat {
  /** Parts the university will not accept a dissertation without. */
  requiredParts: Part[];
}

export const DEFAULT_COMMITTEE_FORMAT: CommitteeFormat = Object.freeze({
  lineSpacing: 'double',
  margins: Object.freeze({ top: 1, right: 1, bottom: 1, left: 1 }),
  pageNumbers: 'bottom_center',
  requiredParts: ['title_page', 'committee', 'abstract', 'contents', 'bibliography'] as Part[],
});

export interface WordTemplate {
  fileId: number;
  filename: string;
}

export interface CommitteeSettings {
  format: CommitteeFormat;
  /** False until somebody has saved these settings. */
  isSet: boolean;
  template: WordTemplate | null;
}

function pick<T extends string>(options: readonly T[], value: unknown, otherwise: T): T {
  return options.find((option) => option === value) ?? otherwise;
}

function margin(value: unknown): number | null {
  const inches = typeof value === 'number' ? value : Number.parseFloat(String(value));
  return inches >= MARGIN_LIMITS.smallest && inches <= MARGIN_LIMITS.largest
    ? Math.round(inches * 100) / 100
    : null;
}

/** The settings from a form or from the database, with what is wrong with them. */
export function readCommitteeFormat(given: Readonly<Record<string, unknown>>): {
  format: CommitteeFormat;
  errors: string[];
} {
  const defaults = DEFAULT_COMMITTEE_FORMAT;
  const errors: string[] = [];
  const margins = { ...defaults.margins };
  const givenMargins = (given.margins ?? {}) as Record<string, unknown>;
  for (const side of MARGIN_SIDES) {
    const value = margin(givenMargins[side]);
    if (value === null) {
      errors.push(
        `The ${side} margin has to be between ${MARGIN_LIMITS.smallest} and ${MARGIN_LIMITS.largest} inches.`,
      );
    } else {
      margins[side] = value;
    }
  }
  const required = Array.isArray(given.requiredParts) ? given.requiredParts : [];
  return {
    format: {
      lineSpacing: pick(LINE_SPACINGS, given.lineSpacing, defaults.lineSpacing),
      margins,
      pageNumbers: pick(PAGE_NUMBER_PLACES, given.pageNumbers, defaults.pageNumbers),
      requiredParts: PARTS.filter((part) => required.includes(part) && isPart(part)),
    },
    errors,
  };
}

export async function findCommitteeSettings(
  db: Pool | PoolConnection,
  manuscriptId: number,
): Promise<CommitteeSettings> {
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT md.committee_format, f.id AS file_id, f.original_filename
       FROM manuscript_detail md
       LEFT JOIN file_object f ON f.id = md.word_template_file_id
      WHERE md.content_item_id = ?`,
    [manuscriptId],
  );
  const stored: unknown =
    typeof row?.committee_format === 'string'
      ? JSON.parse(row.committee_format)
      : (row?.committee_format ?? null);
  return {
    format:
      stored === null
        ? DEFAULT_COMMITTEE_FORMAT
        : readCommitteeFormat(stored as Record<string, unknown>).format,
    isSet: stored !== null,
    template:
      row === null || row.file_id === null
        ? null
        : { fileId: Number(row.file_id), filename: String(row.original_filename) },
  };
}

export async function saveCommitteeFormat(
  db: Pool | PoolConnection,
  manuscriptId: number,
  format: CommitteeFormat,
): Promise<void> {
  await execute(
    db,
    'UPDATE manuscript_detail SET committee_format = CAST(? AS JSON) WHERE content_item_id = ?',
    [JSON.stringify(format), manuscriptId],
  );
}

/** Null takes the template away. Its file stays, as any detached file does. */
export async function setWordTemplate(
  db: Pool | PoolConnection,
  manuscriptId: number,
  fileId: number | null,
): Promise<void> {
  await execute(
    db,
    'UPDATE manuscript_detail SET word_template_file_id = ? WHERE content_item_id = ?',
    [fileId, manuscriptId],
  );
}

/** Required parts the document would come without, and why. */
export function missingParts(
  format: CommitteeFormat,
  parts: readonly PartRecord[],
  manuscript: ManuscriptRecord,
): { part: Part; reason: 'off' | 'empty' }[] {
  return parts
    .filter((record) => format.requiredParts.includes(record.part))
    .filter((record) => !record.isOn || partState(record, manuscript) === 'empty')
    .map((record) => ({ part: record.part, reason: record.isOn ? 'empty' : 'off' }));
}
