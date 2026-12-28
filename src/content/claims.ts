/**
 * The claims the operator makes, and where each source stands on them.
 *
 * A claim is recorded once and may be made in several places. The text says
 * where, with a code that `marks.ts` takes out of everything another person
 * reads; `claim_place` is rebuilt from it by every save, like `mention`.
 *
 * Administrator only, and private by construction: a claim is not a content
 * item, so no public page, search, share link or build can reach one. The
 * reads still take a `Viewer`, because the pieces and sources they name are.
 *
 * Nothing here works out what a source thinks. The operator says so.
 */
import type { RowDataPacket } from 'mysql2/promise';
import {
  execute,
  queryOne,
  queryRows,
  withTransaction,
  type Pool,
  type PoolConnection,
} from '../db/pool.js';
import { parseStoredCslItem, sourceByline } from '../citations/csl.js';
import { lastSentence, markContext, parseClaims, plainWords } from './marks.js';
import { locateNotes } from './references.js';
import { visibilityFilter, type Viewer } from './visibility.js';

type Db = Pool | PoolConnection;

export const CLAIM_POSITIONS = ['agrees', 'partly', 'disagrees'] as const;
export type ClaimPosition = (typeof CLAIM_POSITIONS)[number];

export const POSITION_LABELS: Readonly<Record<ClaimPosition, string>> = Object.freeze({
  agrees: 'Agrees',
  partly: 'Partly agrees',
  disagrees: 'Disagrees',
});

export function isClaimPosition(value: unknown): value is ClaimPosition {
  return typeof value === 'string' && (CLAIM_POSITIONS as readonly string[]).includes(value);
}

/** What the columns accept. */
export const MAX_WORDING = 1000;
export const MAX_CLAIM_NOTE = 5000;
export const MAX_CLAIM_PAGES = 190;

export interface ClaimPlace {
  itemId: number;
  kind: string;
  title: string;
  context: string;
}

export interface ClaimSource {
  id: number;
  slug: string;
  title: string;
  byline: string;
  position: ClaimPosition;
  pages: string;
  note: string;
  /** Cited in at least one piece where the claim is made. */
  cited: boolean;
}

export type ClaimTask = 'nothing' | 'answer' | 'sources';

export interface Claim {
  code: string;
  wording: string;
  note: string;
  /** In reading order. Empty once the sentence is gone from the text. */
  places: ClaimPlace[];
  sources: ClaimSource[];
  toDo: ClaimTask;
}

// --- Wording ---------------------------------------------------------------

/**
 * What a claim says until its author restates it: the words selected, however
 * many sentences they are, or the sentence just written. What a footnote says
 * is not part of the sentence it hangs on.
 */
export function wordingFrom(before: string, selected = ''): string {
  const chosen = plainWords(withoutNotes(selected));
  const words = chosen === '' ? lastSentence(withoutNotes(before)) : chosen;
  return words.slice(0, MAX_WORDING) || 'Not worded yet';
}

function withoutNotes(markdown: string): string {
  return locateNotes(markdown).reduceRight(
    (text, { start, end }) => text.slice(0, start - 2) + text.slice(end + 1),
    markdown,
  );
}

// --- The projection --------------------------------------------------------

/**
 * Rebuilds where one piece makes its claims. Runs inside `rebuildReferences`.
 *
 * A code with no claim behind it gets one, worded as the sentence it follows.
 * That happens when the editor could not reach the server, or when an old
 * version is restored, and the author's code must not then mean nothing.
 */
export async function rebuildClaimPlaces(
  connection: PoolConnection,
  itemId: number,
  markdown: string,
): Promise<void> {
  await execute(connection, 'DELETE FROM claim_place WHERE content_item_id = ?', [itemId]);
  const claims = parseClaims(markdown);
  if (claims.length === 0) return;

  await execute(
    connection,
    `INSERT INTO claim_place (content_item_id, position, code, context)
     VALUES ${claims.map(() => '(?, ?, ?, ?)').join(', ')}`,
    claims.flatMap((claim, position) => [
      itemId,
      position,
      claim.code,
      markContext(markdown, claim.index),
    ]),
  );
  await execute(
    connection,
    `INSERT IGNORE INTO claim (code, wording) VALUES ${claims.map(() => '(?, ?)').join(', ')}`,
    claims.flatMap((claim) => [claim.code, wordingFrom(markdown.slice(0, claim.index))]),
  );
}

// --- Writing ---------------------------------------------------------------

/** Records a claim the moment it is marked, unless its code already has one. */
export async function startClaim(db: Db, code: string, wording: string): Promise<void> {
  await execute(db, 'INSERT IGNORE INTO claim (code, wording) VALUES (?, ?)', [code, wording]);
}

/** False when there is no such claim. */
export async function saveClaim(
  db: Db,
  code: string,
  wording: string,
  note: string,
): Promise<boolean> {
  if ((await claimId(db, code)) === null) return false;
  await execute(db, 'UPDATE claim SET wording = ?, note = ? WHERE code = ?', [
    wording.trim(),
    note.trim() || null,
    code,
  ]);
  return true;
}

export interface ClaimSourceInput {
  position: ClaimPosition;
  pages: string;
  note: string;
}

async function claimId(db: Db, code: string, lock: '' | 'FOR UPDATE' = ''): Promise<number | null> {
  const row = await queryOne<RowDataPacket & { id: number }>(
    db,
    `SELECT id FROM claim WHERE code = ? ${lock}`,
    [code],
  );
  return row === null ? null : Number(row.id);
}

/**
 * Puts a source on a claim it is not on yet.
 *
 * The form for this starts empty, so letting it replace what is recorded would
 * wipe the pages and the note of a source somebody forgot they had added.
 */
export async function addClaimSource(
  pool: Pool,
  code: string,
  sourceId: number,
  input: ClaimSourceInput,
): Promise<'added' | 'already_there' | 'invalid'> {
  return withTransaction(pool, async (connection) => {
    const id = await claimId(connection, code, 'FOR UPDATE');
    const there = await queryOne<RowDataPacket>(
      connection,
      'SELECT claim_id FROM claim_source WHERE claim_id = ? AND source_item_id = ?',
      [id ?? 0, sourceId],
    );
    if (there !== null) return 'already_there';
    return (await setClaimSource(connection, code, sourceId, input)) ? 'added' : 'invalid';
  });
}

/** Records where a source stands, replacing what was recorded before. */
export async function setClaimSource(
  db: Db,
  code: string,
  sourceId: number,
  input: ClaimSourceInput,
): Promise<boolean> {
  const id = await claimId(db, code);
  const source = await queryOne<RowDataPacket>(
    db,
    `SELECT id FROM content_item WHERE id = ? AND kind = 'source'`,
    [sourceId],
  );
  if (id === null || source === null) return false;
  await execute(
    db,
    `INSERT INTO claim_source (claim_id, source_item_id, position, pages, note)
     VALUES (?, ?, ?, ?, ?) AS incoming
     ON DUPLICATE KEY UPDATE position = incoming.position, pages = incoming.pages,
                             note = incoming.note`,
    [id, sourceId, input.position, input.pages.trim() || null, input.note.trim() || null],
  );
  return true;
}

export async function removeClaimSource(db: Db, code: string, sourceId: number): Promise<boolean> {
  const result = await execute(
    db,
    `DELETE cs FROM claim_source cs JOIN claim c ON c.id = cs.claim_id
      WHERE c.code = ? AND cs.source_item_id = ?`,
    [code, sourceId],
  );
  return result.affectedRows > 0;
}

/**
 * Deletes a claim that is no longer made anywhere.
 *
 * One still in the text is refused: its code would come back as a new claim
 * with none of its sources the next time that piece was saved.
 */
export async function deleteClaim(
  pool: Pool,
  code: string,
): Promise<'deleted' | 'in_text' | 'not_found'> {
  return withTransaction(pool, async (connection) => {
    const place = await queryOne<RowDataPacket>(
      connection,
      'SELECT code FROM claim_place WHERE code = ? LIMIT 1',
      [code],
    );
    if (place !== null) return 'in_text';
    const result = await execute(connection, 'DELETE FROM claim WHERE code = ?', [code]);
    return result.affectedRows > 0 ? 'deleted' : 'not_found';
  });
}

// --- Reading ---------------------------------------------------------------

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return groups;
}

export function taskFor(sources: readonly ClaimSource[], placed: boolean): ClaimTask {
  // With nowhere to answer it, an objection to a claim that has been taken out
  // is not work waiting to be done.
  if (placed && sources.some((source) => source.position === 'disagrees' && !source.cited)) {
    return 'answer';
  }
  return sources.some((source) => source.position !== 'disagrees') ? 'nothing' : 'sources';
}

/**
 * Claims in the order a reader meets them: by the manuscript's outline, then
 * those in pieces that are in no outline, then those no longer in any text.
 *
 * `codes` narrows it to some of them. An empty list asks for none.
 */
export async function listClaims(
  db: Db,
  viewer: Viewer,
  codes?: readonly string[],
): Promise<Claim[]> {
  if (codes?.length === 0) return [];
  const only = codes === undefined ? '' : ` AND c.code IN (${codes.map(() => '?').join(', ')})`;
  const wanted = codes ?? [];

  const visible = visibilityFilter(viewer, 'ci');
  const [claims, placeRows, sourceRows] = await Promise.all([
    queryRows<RowDataPacket & { code: string; wording: string; note: string | null }>(
      db,
      `SELECT c.code, c.wording, c.note FROM claim c WHERE TRUE${only}
        ORDER BY c.created_at ASC, c.id ASC`,
      [...wanted],
    ),
    queryRows<
      RowDataPacket & {
        code: string;
        item_id: number;
        kind: string;
        title: string;
        context: string;
      }
    >(
      db,
      // An item can be in two manuscripts; its earliest place decides.
      `SELECT c.code, ci.id AS item_id, ci.kind, ci.title, c.context
         FROM claim_place c
         JOIN content_item ci ON ci.id = c.content_item_id
         LEFT JOIN (
           SELECT content_item_id,
                  MIN(CONCAT(LPAD(manuscript_item_id, 20, '0'), LPAD(position, 10, '0'))) AS place
             FROM manuscript_section
            GROUP BY content_item_id
         ) outline ON outline.content_item_id = ci.id
        WHERE ${visible.sql}${only}
        ORDER BY outline.place IS NULL ASC, outline.place ASC, ci.title ASC, ci.id ASC,
                 c.position ASC`,
      [...visible.params, ...wanted],
    ),
    queryRows<
      RowDataPacket & {
        code: string;
        id: number;
        slug: string;
        title: string;
        csl_json: unknown;
        issued_year: number | null;
        position: ClaimPosition;
        pages: string | null;
        note: string | null;
        cited: number;
      }
    >(
      db,
      `SELECT c.code, ci.id, ci.slug, ci.title, sd.csl_json, sd.issued_year,
              cs.position, cs.pages, cs.note,
              EXISTS (
                SELECT 1 FROM claim_place cp
                  JOIN citation ct ON ct.citing_item_id = cp.content_item_id
                 WHERE cp.code = c.code AND ct.source_item_id = cs.source_item_id
              ) AS cited
         FROM claim_source cs
         JOIN claim c ON c.id = cs.claim_id
         JOIN content_item ci ON ci.id = cs.source_item_id
         JOIN source_detail sd ON sd.content_item_id = ci.id
        WHERE ${visible.sql}${only}
        ORDER BY cs.position ASC, ci.title ASC, ci.id ASC`,
      [...visible.params, ...wanted],
    ),
  ]);

  const places = groupBy(placeRows, (row) => row.code);
  const sources = groupBy(sourceRows, (row) => row.code);
  const order = [...new Set(placeRows.map((row) => row.code))];
  const rank = (code: string): number => {
    const at = order.indexOf(code);
    return at === -1 ? order.length : at;
  };

  return claims
    .map((claim) => {
      const held = (sources.get(claim.code) ?? []).map((row) => ({
        id: Number(row.id),
        slug: row.slug,
        title: row.title,
        byline: sourceByline(parseStoredCslItem(row.csl_json), row.issued_year),
        position: row.position,
        pages: row.pages ?? '',
        note: row.note ?? '',
        cited: Number(row.cited) === 1,
      }));
      const made = (places.get(claim.code) ?? []).map((row) => ({
        itemId: Number(row.item_id),
        kind: row.kind,
        title: row.title,
        context: row.context,
      }));
      return {
        code: claim.code,
        wording: claim.wording,
        note: claim.note ?? '',
        places: made,
        sources: held,
        toDo: taskFor(held, made.length > 0),
      };
    })
    .sort((a, b) => rank(a.code) - rank(b.code));
}

export async function findClaim(db: Db, viewer: Viewer, code: string): Promise<Claim | null> {
  return (await listClaims(db, viewer, [code]))[0] ?? null;
}

export const CLAIM_FILTERS = ['no-sources', 'no-disagreement', 'not-cited'] as const;
export type ClaimFilter = (typeof CLAIM_FILTERS)[number];

export const FILTER_LABELS: Readonly<Record<ClaimFilter, string>> = Object.freeze({
  'no-sources': 'No sources',
  'no-disagreement': 'No disagreement recorded',
  'not-cited': 'Disagreement not cited',
});

export function matchesFilter(claim: Claim, filter: ClaimFilter): boolean {
  if (filter === 'no-sources') return claim.sources.length === 0;
  if (filter === 'not-cited') return claim.toDo === 'answer';
  return !claim.sources.some((source) => source.position === 'disagrees');
}

export interface SourceStand {
  code: string;
  wording: string;
  position: ClaimPosition;
  pages: string;
  note: string;
}

/** Where one source stands across the dissertation. */
export async function listStandsOf(
  db: Db,
  viewer: Viewer,
  sourceId: number,
): Promise<SourceStand[]> {
  const claims = await listClaims(db, viewer);
  return claims.flatMap(({ code, wording, sources }) =>
    sources
      .filter((source) => source.id === sourceId)
      .map(({ position, pages, note }) => ({ code, wording, position, pages, note })),
  );
}
