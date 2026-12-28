/**
 * The marks in the operator's texts, and their private notes.
 *
 * `rebuildMarks` runs inside `rebuildReferences`, so `writing_mark` is the same
 * kind of thing as `mention`: derived from the prose in the transaction that
 * saved it, and written by nothing else.
 *
 * Administrator only. A mark says what the author has not finished, and its
 * note may say why; no public read touches either table.
 */
import { randomBytes } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { PRIVATE_CODE_KINDS, markContext, parseMarks, type MarkKind } from './marks.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';

/** A code for a new mark. The editor makes its own the same way. */
export function newMarkCode(): string {
  const letters = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(randomBytes(8), (byte) => letters.charAt(byte % letters.length)).join('');
}

/** Longest note the column accepts. */
export const MAX_MARK_NOTE = 2000;

const STORED_KIND: Readonly<Record<MarkKind, string>> = Object.freeze({
  'source-needed': 'source_needed',
  'come-back': 'come_back',
  're-edit': 're_edit',
});

export async function rebuildMarks(
  connection: PoolConnection,
  itemId: number,
  markdown: string,
): Promise<void> {
  await execute(connection, 'DELETE FROM writing_mark WHERE content_item_id = ?', [itemId]);
  const marks = parseMarks(markdown);
  if (marks.length === 0) return;

  await execute(
    connection,
    `INSERT INTO writing_mark (content_item_id, position, code, kind, context)
     VALUES ${marks.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
    marks.flatMap((mark, position) => [
      itemId,
      position,
      mark.code,
      STORED_KIND[mark.kind],
      markContext(markdown, mark.index),
    ]),
  );
}

/**
 * Gives the notes on this text's marks to the item it was just saved in.
 *
 * A passage cut from one chapter and pasted into another brings its notes, so
 * deleting the first chapter afterwards must not take them. For a save only:
 * rebuilding an untouched text says nothing about where a passage went.
 */
export async function bringMarkNotes(
  connection: PoolConnection,
  itemId: number,
  markdown: string,
): Promise<void> {
  const marks = parseMarks(markdown);
  if (marks.length === 0) return;
  await execute(
    connection,
    `UPDATE writing_mark_note SET content_item_id = ?
      WHERE code IN (${marks.map(() => '?').join(', ')})`,
    [itemId, ...marks.map((mark) => mark.code)],
  );
}

/**
 * Hands the notes of an item about to be deleted to whatever else holds a copy
 * of their marks. The rest go with the item, by the foreign key.
 */
export async function keepCopiedMarkNotes(
  connection: PoolConnection,
  itemId: number,
): Promise<void> {
  await execute(
    connection,
    `UPDATE writing_mark_note n
       JOIN writing_mark wm ON wm.code = n.code AND wm.content_item_id <> n.content_item_id
        SET n.content_item_id = wm.content_item_id
      WHERE n.content_item_id = ?`,
    [itemId],
  );
}

/** The notes on marks with these codes, by code. */
export async function findMarkNotes(
  db: Pool | PoolConnection,
  codes: readonly string[],
): Promise<Record<string, string>> {
  if (codes.length === 0) return {};
  const rows = await queryRows<RowDataPacket & { code: string; note: string }>(
    db,
    `SELECT code, note FROM writing_mark_note WHERE code IN (${codes.map(() => '?').join(', ')})`,
    [...codes],
  );
  return Object.fromEntries(rows.map((row) => [row.code, row.note]));
}

/** Saves a note, or removes it when it is empty. */
export async function saveMarkNote(
  db: Pool | PoolConnection,
  itemId: number,
  code: string,
  note: string,
): Promise<void> {
  const text = note.trim();
  if (text === '') {
    await execute(db, 'DELETE FROM writing_mark_note WHERE code = ?', [code]);
    return;
  }
  await execute(
    db,
    `INSERT INTO writing_mark_note (code, content_item_id, note)
     VALUES (?, ?, ?) AS incoming
     ON DUPLICATE KEY UPDATE note = incoming.note, content_item_id = incoming.content_item_id`,
    [code, itemId, text],
  );
}

export interface OpenMark {
  itemId: number;
  itemKind: string;
  slug: string;
  title: string;
  kind: MarkKind;
  code: string;
  context: string;
  note: string | null;
}

/** Everything still marked, piece by piece, in the order it is written. */
export async function listOpenMarks(
  db: Pool | PoolConnection,
  viewer: Viewer,
  kind?: MarkKind,
): Promise<OpenMark[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.id, ci.kind AS item_kind, ci.slug, ci.title,
            wm.kind, wm.code, wm.context, n.note
       FROM writing_mark wm
       JOIN content_item ci ON ci.id = wm.content_item_id
       LEFT JOIN writing_mark_note n ON n.code = wm.code
      WHERE ${visible.sql}${kind === undefined ? '' : ' AND wm.kind = ?'}
      ORDER BY ci.title ASC, ci.id ASC, wm.position ASC`,
    [...visible.params, ...(kind === undefined ? [] : [STORED_KIND[kind]])],
  );
  return rows.map((row) => ({
    itemId: Number(row.id),
    itemKind: String(row.item_kind),
    slug: String(row.slug),
    title: String(row.title),
    kind: String(row.kind).replace('_', '-') as MarkKind,
    code: String(row.code),
    context: String(row.context),
    note: (row.note as string | null) ?? null,
  }));
}

/**
 * Notes whose mark is no longer in any text: finished, or cut and not yet
 * pasted. An earlier version of the text still names them.
 */
export async function listFinishedMarkNotes(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<{ itemKind: string; slug: string; code: string; note: string }[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<
    RowDataPacket & { item_kind: string; slug: string; code: string; note: string }
  >(
    db,
    `SELECT ci.kind AS item_kind, ci.slug, n.code, n.note
       FROM writing_mark_note n
       JOIN content_item ci ON ci.id = n.content_item_id
      WHERE ${visible.sql}
        AND NOT EXISTS (SELECT 1 FROM writing_mark wm WHERE wm.code = n.code)
      ORDER BY ci.title ASC, ci.id ASC, n.code ASC`,
    visible.params,
  );
  return rows.map(({ item_kind, slug, code, note }) => ({ itemKind: item_kind, slug, code, note }));
}

/**
 * SQL for prose as this viewer may search it.
 *
 * Search reads stored text, codes included. Without this a visitor looking for
 * "come-back" would be handed every published piece its author still means to
 * return to. `column` is one of our own column names, never input.
 */
export function searchableProse(viewer: Viewer, column: string): string {
  if (isAdmin(viewer)) return column;
  // Rewriting is the slow path, so only text holding a mark takes it.
  const codes = PRIVATE_CODE_KINDS.map((kind) => `LOCATE('[[${kind}:', ${column})`).join(' + ');
  const pattern = `\\\\[\\\\[(${PRIVATE_CODE_KINDS.join('|')}):[a-z0-9]{1,16}\\\\]\\\\]`;
  return `IF(${codes} > 0, REGEXP_REPLACE(${column}, '${pattern}', ' '), ${column})`;
}

export type MarkCounts = Record<MarkKind, number>;

/** How many of each kind are open, over everything the viewer may see. */
export async function countOpenMarks(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<MarkCounts> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { kind: string; total: number }>(
    db,
    `SELECT wm.kind, COUNT(*) AS total
       FROM writing_mark wm
       JOIN content_item ci ON ci.id = wm.content_item_id
      WHERE ${visible.sql}
      GROUP BY wm.kind`,
    visible.params,
  );
  const counts: MarkCounts = { 'source-needed': 0, 'come-back': 0, 're-edit': 0 };
  for (const row of rows) counts[row.kind.replace('_', '-') as MarkKind] = Number(row.total);
  return counts;
}
