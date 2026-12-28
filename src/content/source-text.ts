/**
 * The text of a source, page by page, for finding and quoting a passage.
 *
 * Administrator only, whatever the visibility of the source. A public source
 * page says a book exists; its text is usually somebody else's published work,
 * so every read here answers nobody but the operator, and the public export
 * and the site's own search never come here. `visibilityFilter` is applied as
 * well, because the rows are joined to content items like any others.
 *
 * `worker/jobs/source_text.py` turns a file into pages; nothing reaches a
 * source until the operator has said which one it is.
 */
import type { RowDataPacket } from 'mysql2/promise';
import {
  execute,
  limitOffsetClause,
  queryOne,
  queryRows,
  withTransaction,
  type Pool,
  type PoolConnection,
} from '../db/pool.js';
import { isSourceType, parseStoredCslItem, sourceByline } from '../citations/csl.js';
import { buildSegments, escapeLike, parseSearchQuery, type SearchSegment } from './search.js';
import { createSourceIn, type SourceInput } from './sources.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';

type Db = Pool | PoolConnection;

export const MAX_LABEL = 40;
/** A page of small print is about 6,000 characters; an unpaged report is one page. */
export const MAX_PAGE_LENGTH = 2_000_000;
/** What the MEDIUMBLOB column holds, less room for the rest of the packet. */
export const MAX_TEXT_BYTES = 15 * 1024 * 1024;

export interface TextPage {
  position: number;
  label: string;
  body: string;
}

export interface TextPageView extends TextPage {
  /** Stays with the page; `position` moves when one is added before it. */
  id: number;
  total: number;
  previous: number | null;
  next: number | null;
}

// --- Reading ---------------------------------------------------------------

/** How many pages a source has, and how many carry no printed number. */
export async function countPages(
  db: Db,
  viewer: Viewer,
  sourceId: number,
): Promise<{ pages: number; unnumbered: number }> {
  if (!isAdmin(viewer)) return { pages: 0, unnumbered: 0 };
  const row = await queryOne<RowDataPacket & { pages: number; unnumbered: number }>(
    db,
    `SELECT COUNT(*) AS pages, COALESCE(SUM(label IS NULL), 0) AS unnumbered
       FROM source_text_page WHERE source_item_id = ?`,
    [sourceId],
  );
  return { pages: Number(row?.pages ?? 0), unnumbered: Number(row?.unnumbered ?? 0) };
}

/** One page, or null. `position` 0 asks for the first. */
export async function findPage(
  db: Db,
  viewer: Viewer,
  sourceId: number,
  position: number,
): Promise<TextPageView | null> {
  if (!isAdmin(viewer)) return null;
  const row = await queryOne<
    RowDataPacket & {
      id: number;
      position: number;
      label: string | null;
      body: string;
      total: number;
      previous: number | null;
      next: number | null;
    }
  >(
    db,
    `SELECT p.id, p.position, p.label, p.body,
            (SELECT COUNT(*) FROM source_text_page WHERE source_item_id = p.source_item_id) AS total,
            (SELECT MAX(position) FROM source_text_page
              WHERE source_item_id = p.source_item_id AND position < p.position) AS previous,
            (SELECT MIN(position) FROM source_text_page
              WHERE source_item_id = p.source_item_id AND position > p.position) AS next
       FROM source_text_page p
      WHERE p.source_item_id = ? AND p.position >= ?
      ORDER BY p.position ASC LIMIT 1`,
    [sourceId, position],
  );
  if (row === null || (position > 0 && Number(row.position) !== position)) return null;
  return {
    id: Number(row.id),
    position: Number(row.position),
    label: row.label ?? '',
    body: row.body,
    total: Number(row.total),
    previous: row.previous === null ? null : Number(row.previous),
    next: row.next === null ? null : Number(row.next),
  };
}

/** Where the page printed "45" is, for the box that jumps to it. */
export async function findPosition(
  db: Db,
  viewer: Viewer,
  sourceId: number,
  label: string,
): Promise<number | null> {
  if (!isAdmin(viewer)) return null;
  const row = await queryOne<RowDataPacket & { position: number }>(
    db,
    `SELECT position FROM source_text_page
      WHERE source_item_id = ? AND label = ? ORDER BY position ASC LIMIT 1`,
    [sourceId, label.trim()],
  );
  return row === null ? null : Number(row.position);
}

export interface TextHit {
  sourceId: number;
  slug: string;
  title: string;
  byline: string;
  position: number;
  label: string;
  snippet: SearchSegment[];
}

const HITS = 20;

/**
 * Pages holding every word asked for, those with the whole phrase first.
 *
 * A scan, like the site's own search: a few thousand pages is a few megabytes,
 * and `LIKE` finds "Iasi" where the page prints "Iași".
 */
export async function searchTexts(
  db: Db,
  viewer: Viewer,
  query: string,
  options: { sourceId?: number; offset?: number } = {},
): Promise<{ hits: TextHit[]; total: number }> {
  const words = parseSearchQuery(query);
  if (!isAdmin(viewer) || words.length === 0) return { hits: [], total: 0 };
  const phrase = query.replace(/"/g, '').trim().replace(/\s+/g, ' ').slice(0, 300);
  const visible = visibilityFilter(viewer, 'ci');
  const offset = Math.max(options.offset ?? 0, 0);

  const rows = await queryRows<
    RowDataPacket & {
      id: number;
      slug: string;
      title: string;
      csl_json: unknown;
      issued_year: number | null;
      position: number;
      label: string | null;
      body: string;
      whole: number;
      total: number;
    }
  >(
    db,
    `SELECT hit.*, p.body, ci.slug, ci.title, sd.csl_json, sd.issued_year
       FROM (
         SELECT p.source_item_id AS id, p.position, p.label,
                p.body LIKE ? ESCAPE '\\\\' AS whole, COUNT(*) OVER () AS total
           FROM source_text_page p
           JOIN content_item ci ON ci.id = p.source_item_id
          WHERE ${visible.sql}
            ${options.sourceId === undefined ? '' : 'AND p.source_item_id = ?'}
            ${words.map(() => `AND p.body LIKE ? ESCAPE '\\\\'`).join(' ')}
          ORDER BY whole DESC, ci.title ASC, ci.id ASC, p.position ASC
          ${limitOffsetClause(HITS, offset)}
       ) hit
       JOIN source_text_page p ON p.source_item_id = hit.id AND p.position = hit.position
       JOIN content_item ci ON ci.id = hit.id
       JOIN source_detail sd ON sd.content_item_id = hit.id
      ORDER BY hit.whole DESC, ci.title ASC, ci.id ASC, hit.position ASC`,
    [
      `%${escapeLike(phrase)}%`,
      ...visible.params,
      ...(options.sourceId === undefined ? [] : [options.sourceId]),
      ...words.map((word) => `%${escapeLike(word)}%`),
    ],
  );

  return {
    total: Number(rows[0]?.total ?? 0),
    hits: rows.map((row) => ({
      sourceId: Number(row.id),
      slug: row.slug,
      title: row.title,
      byline: sourceByline(parseStoredCslItem(row.csl_json), row.issued_year),
      position: Number(row.position),
      label: row.label ?? '',
      snippet: buildSegments(
        row.body.replace(/\s+/g, ' '),
        Number(row.whole) === 1 ? [phrase] : words,
      ),
    })),
  };
}

/**
 * Which sources name each of these, and on how many pages.
 *
 * For the panel's related sources. `names` holds every name an item goes by.
 */
export async function countPagesNaming(
  db: Db,
  viewer: Viewer,
  names: ReadonlyMap<number, readonly string[]>,
): Promise<{ sourceId: number; itemId: number; pages: number }[]> {
  const wanted = [...names].filter(([, known]) => known.length > 0);
  if (!isAdmin(viewer) || wanted.length === 0) return [];
  const likes = (known: readonly string[]): string =>
    known.map(() => `body LIKE ? ESCAPE '\\\\'`).join(' OR ');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT source_item_id, ${wanted
      .map(([, known], index) => `SUM(${likes(known)}) AS named_${index}`)
      .join(', ')}
       FROM source_text_page GROUP BY source_item_id`,
    wanted.flatMap(([, known]) => known.map((name) => `%${escapeLike(name)}%`)),
  );
  return rows.flatMap((row) =>
    wanted
      .map(([itemId], index) => ({
        sourceId: Number(row.source_item_id),
        itemId,
        pages: Number(row[`named_${index}`]),
      }))
      .filter((entry) => entry.pages > 0),
  );
}

/** Every page of every source, for the full private export. */
export async function listSourcesWithText(
  db: Db,
  viewer: Viewer,
): Promise<{ id: number; slug: string; title: string }[]> {
  if (!isAdmin(viewer)) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { id: number; slug: string; title: string }>(
    db,
    `SELECT ci.id, ci.slug, ci.title FROM content_item ci
      WHERE EXISTS (SELECT 1 FROM source_text_page p WHERE p.source_item_id = ci.id)
        AND ${visible.sql}
      ORDER BY ci.title ASC, ci.id ASC`,
    visible.params,
  );
  return rows.map(({ id, slug, title }) => ({ id: Number(id), slug, title }));
}

export async function readPages(db: Db, viewer: Viewer, sourceId: number): Promise<TextPage[]> {
  if (!isAdmin(viewer)) return [];
  const rows = await queryRows<
    RowDataPacket & { position: number; label: string | null; body: string }
  >(
    db,
    `SELECT position, label, body FROM source_text_page
      WHERE source_item_id = ? ORDER BY position ASC`,
    [sourceId],
  );
  return rows.map((row) => ({
    position: Number(row.position),
    label: row.label ?? '',
    body: row.body,
  }));
}

// --- Writing a page at a time ----------------------------------------------

/** One paragraph to a blank line, however the text was pasted. */
export function tidyPage(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const storedLabel = (label: string): string | null => label.trim().slice(0, MAX_LABEL) || null;

/** Why a page was not written: nothing in it, or the page meant is not there. */
export type PageRefusal = 'empty' | 'gone';

/** Where a page stands now, or null once it has been deleted. */
async function positionOf(db: Db, sourceId: number, pageId: number): Promise<number | null> {
  const row = await queryOne<RowDataPacket & { position: number }>(
    db,
    'SELECT position FROM source_text_page WHERE source_item_id = ? AND id = ?',
    [sourceId, pageId],
  );
  return row === null ? null : Number(row.position);
}

/** Adds a page after the one with id `after`, or at the end. Returns its position. */
export async function addPage(
  pool: Pool,
  sourceId: number,
  page: { label: string; body: string },
  after?: number,
): Promise<number | PageRefusal> {
  const body = tidyPage(page.body);
  if (body === '') return 'empty';
  return withTransaction(pool, async (connection) => {
    // Holds the source so that two pages added at once do not take one place.
    const source = await queryOne<RowDataPacket>(
      connection,
      `SELECT id FROM content_item WHERE id = ? AND kind = 'source' FOR UPDATE`,
      [sourceId],
    );
    if (source === null) return 'gone';
    // 0 is before the first.
    const before = after ? await positionOf(connection, sourceId, after) : (after ?? null);
    if (after !== undefined && before === null) return 'gone';
    const last = await queryOne<RowDataPacket & { last: number | null }>(
      connection,
      'SELECT MAX(position) AS last FROM source_text_page WHERE source_item_id = ?',
      [sourceId],
    );
    const position = (before ?? Number(last?.last ?? 0)) + 1;
    await execute(
      connection,
      // Last first, or a page would land on the one after it.
      `UPDATE source_text_page SET position = position + 1
        WHERE source_item_id = ? AND position >= ? ORDER BY position DESC`,
      [sourceId, position],
    );
    await execute(
      connection,
      'INSERT INTO source_text_page (source_item_id, position, label, body) VALUES (?, ?, ?, ?)',
      [sourceId, position, storedLabel(page.label), body],
    );
    return position;
  });
}

/** Corrects a page. Returns where it stands, which may have changed since it was opened. */
export async function savePage(
  db: Db,
  sourceId: number,
  pageId: number,
  page: { label: string; body: string },
): Promise<number | PageRefusal> {
  const body = tidyPage(page.body);
  if (body === '') return 'empty';
  await execute(
    db,
    'UPDATE source_text_page SET label = ?, body = ? WHERE source_item_id = ? AND id = ?',
    [storedLabel(page.label), body, sourceId, pageId],
  );
  return (await positionOf(db, sourceId, pageId)) ?? 'gone';
}

export async function deletePage(db: Db, sourceId: number, pageId: number): Promise<void> {
  await execute(db, 'DELETE FROM source_text_page WHERE source_item_id = ? AND id = ?', [
    sourceId,
    pageId,
  ]);
}

export async function deleteText(db: Db, sourceId: number): Promise<void> {
  await execute(db, 'DELETE FROM source_text_page WHERE source_item_id = ?', [sourceId]);
}

// --- Bringing in a file ----------------------------------------------------

export type TextImportState = 'pending' | 'ready' | 'failed' | 'imported';

/** What the file says it is. A guess, field by field, for the operator to correct. */
export const DESCRIBED = [
  'type',
  'title',
  'authors',
  'editors',
  'containerTitle',
  'publisher',
  'publisherPlace',
  'volume',
  'issue',
  'page',
  'issued',
  'genre',
  'isbn',
] as const;
export type Described = Record<(typeof DESCRIBED)[number], string>;

export interface TextImportSummary {
  id: number;
  filename: string;
  state: TextImportState;
  error: string | null;
  sourceId: number | null;
  pageCount: number;
  createdAt: Date;
}

export interface TextImport extends TextImportSummary {
  described: Described;
  /** The file's own words about where the text was published. */
  description: string;
  pages: { label: string; body: string }[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const SUMMARY = 'id, original_filename, state, error, source_item_id, page_count, created_at';

function toSummary(row: RowDataPacket): TextImportSummary {
  return {
    id: Number(row.id),
    filename: String(row.original_filename),
    state: row.state as TextImportState,
    error: (row.error as string | null) ?? null,
    sourceId: row.source_item_id === null ? null : Number(row.source_item_id),
    pageCount: Number(row.page_count),
    createdAt: row.created_at as Date,
  };
}

export async function listTextImports(db: Db, viewer: Viewer): Promise<TextImportSummary[]> {
  if (!isAdmin(viewer)) return [];
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ${SUMMARY} FROM source_text_import ORDER BY id DESC LIMIT 200`,
  );
  return rows.map(toSummary);
}

export async function findTextImport(
  db: Db,
  viewer: Viewer,
  id: number,
): Promise<TextImport | null> {
  if (!isAdmin(viewer)) return null;
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT ${SUMMARY}, proposal FROM source_text_import WHERE id = ?`,
    [id],
  );
  if (row === null) return null;
  const proposal = asRecord(
    typeof row.proposal === 'string' ? (JSON.parse(row.proposal) as unknown) : row.proposal,
  );
  const source = asRecord(proposal.source);
  return {
    ...toSummary(row),
    described: Object.fromEntries(
      DESCRIBED.map((field) => [field, asText(source[field])]),
    ) as Described,
    description: asText(proposal.description),
    pages: (Array.isArray(proposal.pages) ? proposal.pages : []).map((entry) => {
      const page = asRecord(entry);
      return { label: asText(page.label), body: asText(page.body) };
    }),
  };
}

export async function requestTextImport(
  pool: Pool,
  file: { filename: string; contents: Buffer },
): Promise<number> {
  return withTransaction(pool, async (connection) => {
    const inserted = await execute(
      connection,
      'INSERT INTO source_text_import (original_filename, document) VALUES (?, ?)',
      [file.filename.slice(0, 255), file.contents],
    );
    await execute(
      connection,
      `INSERT INTO job (kind, payload) VALUES ('source.text', CAST(? AS JSON))`,
      [JSON.stringify({ importId: inserted.insertId })],
    );
    return inserted.insertId;
  });
}

export async function discardTextImport(db: Db, id: number): Promise<void> {
  await execute(db, 'DELETE FROM source_text_import WHERE id = ?', [id]);
}

/** Letters and digits only, so punctuation and accents do not keep two apart. */
function titleKey(title: string): string {
  return title
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * The source a file most likely belongs to, or null.
 *
 * The same title, or one that is the other without its subtitle. The operator
 * confirms it either way.
 */
export async function suggestSource(
  db: Db,
  viewer: Viewer,
  title: string,
): Promise<{ slug: string; title: string } | null> {
  const key = titleKey(title);
  const main = titleKey(title.split(':')[0] ?? '');
  if (key === '') return null;
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { slug: string; title: string }>(
    db,
    `SELECT ci.slug, ci.title FROM content_item ci WHERE ci.kind = 'source' AND ${visible.sql}
      ORDER BY ci.id ASC`,
    visible.params,
  );
  const found =
    rows.find((row) => titleKey(row.title) === key) ??
    rows.find((row) => {
      const other = titleKey(row.title);
      return other === main || titleKey(row.title.split(':')[0] ?? '') === key;
    });
  return found === undefined ? null : { slug: found.slug, title: found.title };
}

export type TextImportOutcome =
  | { ok: true; sourceId: number; created: boolean; pages: number }
  | { ok: false; reason: 'not_ready' | 'unknown_source' | 'has_text' | 'untitled' };

/**
 * Puts a file's pages on a source: one the operator has, or a new private one.
 *
 * A source that already has text is refused. Adding would put the same book on
 * it twice, and replacing would lose corrections made since.
 */
export async function createFromTextImport(
  pool: Pool,
  viewer: Viewer,
  id: number,
  choice: { slug: string } | { described: Described },
): Promise<TextImportOutcome> {
  return withTransaction(pool, async (connection) => {
    // The lock makes a second press of the button wait and then find it used.
    const row = await queryOne<RowDataPacket>(
      connection,
      `SELECT id FROM source_text_import WHERE id = ? AND state = 'ready' FOR UPDATE`,
      [id],
    );
    const found = row === null ? null : await findTextImport(connection, viewer, id);
    if (found === null) return { ok: false, reason: 'not_ready' };

    let sourceId: number;
    if ('slug' in choice) {
      const source = await queryOne<RowDataPacket & { id: number }>(
        connection,
        `SELECT id FROM content_item WHERE kind = 'source' AND slug = ? FOR UPDATE`,
        [choice.slug],
      );
      if (source === null) return { ok: false, reason: 'unknown_source' };
      sourceId = Number(source.id);
      const page = await queryOne<RowDataPacket>(
        connection,
        'SELECT position FROM source_text_page WHERE source_item_id = ? LIMIT 1',
        [sourceId],
      );
      if (page !== null) return { ok: false, reason: 'has_text' };
    } else {
      if (choice.described.title.trim() === '') return { ok: false, reason: 'untitled' };
      sourceId = await createSourceIn(connection, inputFrom(choice.described));
    }

    // A few hundred kilobytes at a time, well under the server's packet limit.
    for (let start = 0; start < found.pages.length; start += 50) {
      const batch = found.pages.slice(start, start + 50);
      await execute(
        connection,
        `INSERT INTO source_text_page (source_item_id, position, label, body)
         VALUES ${batch.map(() => '(?, ?, ?, ?)').join(', ')}`,
        batch.flatMap((page, index) => [
          sourceId,
          start + index + 1,
          storedLabel(page.label),
          page.body,
        ]),
      );
    }
    await execute(
      connection,
      `UPDATE source_text_import
          SET state = 'imported', proposal = NULL, source_item_id = ? WHERE id = ?`,
      [sourceId, id],
    );
    return { ok: true, sourceId, created: !('slug' in choice), pages: found.pages.length };
  });
}

function inputFrom(described: Described): SourceInput {
  const { type, ...fields } = described;
  return {
    cslType: isSourceType(type) ? type : 'document',
    translators: '',
    collectionTitle: '',
    edition: '',
    medium: '',
    accessed: '',
    archive: '',
    archiveLocation: '',
    callNumber: '',
    url: '',
    doi: '',
    language: '',
    note: '',
    titleOriginal: '',
    summary: '',
    visibility: 'private',
    noindex: false,
    ...fields,
  };
}
