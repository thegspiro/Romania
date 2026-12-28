/**
 * The working copy of an essay: what the editor autosaves.
 *
 * A draft is never the essay. Nothing public reads this table, no projection
 * is built from it, and writing one leaves the saved text, its mentions and
 * its history exactly as they were. It becomes the essay only when the
 * operator saves a version, which goes through `updateEssay` like any other
 * save and removes the draft in the same transaction.
 *
 * These functions take no `Viewer`, for the reason the revision reads do not:
 * a draft is unpublished text by definition, every route that reaches one is
 * behind the admin guard and has checked the essay with `findEssayById` first,
 * and a viewer parameter would suggest there could be a public path to one.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryOne, withTransaction, type Pool, type PoolConnection } from '../db/pool.js';

/** Whether two bodies are the same text, whatever their line endings. */
export function sameProse(left: string, right: string): boolean {
  return left.replace(/\r\n/g, '\n') === right.replace(/\r\n/g, '\n');
}

export interface EssayDraft {
  essayId: number;
  title: string;
  bodyMarkdown: string;
  /** The revision the operator started typing from. */
  baseRevision: number;
  version: number;
  updatedAt: Date;
}

export async function findDraft(
  db: Pool | PoolConnection,
  essayId: number,
): Promise<EssayDraft | null> {
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT content_item_id, title, body_markdown, base_revision, version, updated_at
       FROM essay_draft WHERE content_item_id = ?`,
    [essayId],
  );
  if (row === null) return null;
  return {
    essayId: Number(row.content_item_id),
    title: String(row.title),
    bodyMarkdown: String(row.body_markdown ?? ''),
    baseRevision: Number(row.base_revision),
    version: Number(row.version),
    updatedAt: row.updated_at as Date,
  };
}

export interface DraftInput {
  title: string;
  bodyMarkdown: string;
  baseRevision: number;
  /** The version this window last saw; 0 when it has seen no draft. */
  seenVersion: number;
}

export type SaveDraftResult =
  | { outcome: 'saved'; version: number; updatedAt: Date; outdated: boolean }
  /** Another window wrote a draft this one has not seen. Nothing was written. */
  | { outcome: 'stale' }
  | { outcome: 'not_found' };

/**
 * Stores the working copy, unless another window got there first.
 *
 * A draft based on a revision that is no longer the newest is still stored:
 * the text is what must not be lost. `outdated` tells the editor to say so.
 */
export async function saveDraft(
  pool: Pool,
  essayId: number,
  input: DraftInput,
): Promise<SaveDraftResult> {
  return withTransaction(pool, async (connection) => {
    // The same row `updateEssay` locks, so an autosave that races a real save
    // waits for it and then finds its draft gone, rather than recreating it.
    const essay = await queryOne<RowDataPacket & { title: string; body_markdown: string }>(
      connection,
      `SELECT ci.title, ed.body_markdown
         FROM content_item ci
         JOIN essay_detail ed ON ed.content_item_id = ci.id
        WHERE ci.id = ? AND ci.kind = 'essay'
        FOR UPDATE`,
      [essayId],
    );
    if (essay === null) return { outcome: 'not_found' };

    const existing = await findDraft(connection, essayId);
    if ((existing?.version ?? 0) !== input.seenVersion) return { outcome: 'stale' };

    // Nothing differs from the saved text, so there is nothing to keep. This is
    // also what makes an autosave that lands just after its own save harmless:
    // it would otherwise bring back a copy the operator believes was saved.
    if (
      existing === null &&
      essay.title === input.title.trim() &&
      sameProse(essay.body_markdown, input.bodyMarkdown)
    ) {
      return { outcome: 'saved', version: 0, updatedAt: new Date(), outdated: false };
    }

    const newest = await queryOne<RowDataPacket & { highest: number | null }>(
      connection,
      'SELECT MAX(revision_number) AS highest FROM essay_revision WHERE content_item_id = ?',
      [essayId],
    );
    const highest = Number(newest?.highest ?? 0);

    await execute(
      connection,
      `INSERT INTO essay_draft (content_item_id, title, body_markdown, base_revision, version)
       VALUES (?, ?, ?, ?, ?) AS incoming
       ON DUPLICATE KEY UPDATE
         title = incoming.title,
         body_markdown = incoming.body_markdown,
         base_revision = incoming.base_revision,
         version = essay_draft.version + 1,
         updated_at = NOW(3)`,
      // The clock, so that a window still holding the number of a discarded copy
      // cannot pass for one that has seen this one.
      [essayId, input.title, input.bodyMarkdown, input.baseRevision, Date.now()],
    );

    const stored = await findDraft(connection, essayId);
    if (stored === null) throw new Error(`draft for essay ${essayId} vanished inside its write`);
    return {
      outcome: 'saved',
      version: stored.version,
      updatedAt: stored.updatedAt,
      outdated: input.baseRevision !== highest,
    };
  });
}

/**
 * Throws the working copy away, going back to the saved text.
 *
 * Takes the version the operator was looking at, so discarding cannot remove
 * typing from another window that they never saw.
 */
export async function discardDraft(
  db: Pool | PoolConnection,
  essayId: number,
  seenVersion: number,
): Promise<boolean> {
  const result = await execute(
    db,
    'DELETE FROM essay_draft WHERE content_item_id = ? AND version = ?',
    [essayId, seenVersion],
  );
  return result.affectedRows > 0;
}
