/**
 * Names for earlier versions of a text, such as "sent to committee".
 *
 * A name points at a revision and changes nothing about it. Like the revision
 * reads, these take no viewer: they are reached only behind the administrator's
 * guard, after the essay itself has been found.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryRows, type Pool, type PoolConnection } from '../db/pool.js';

export const MAX_REVISION_NAME = 120;

function tidy(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, MAX_REVISION_NAME);
}

/** False when there is no such version or no name was given. */
export async function nameRevision(
  db: Pool | PoolConnection,
  essayId: number,
  revisionNumber: number,
  name: string,
): Promise<boolean> {
  const tidied = tidy(name);
  if (tidied === '') return false;
  const result = await execute(
    db,
    `INSERT INTO essay_revision_name (content_item_id, revision_number, name)
     SELECT content_item_id, revision_number, ?
       FROM essay_revision WHERE content_item_id = ? AND revision_number = ?
     ON DUPLICATE KEY UPDATE name = VALUES(name)`,
    [tidied, essayId, revisionNumber],
  );
  return result.affectedRows > 0;
}

export async function removeRevisionName(
  db: Pool | PoolConnection,
  essayId: number,
  revisionNumber: number,
  name: string,
): Promise<void> {
  await execute(
    db,
    `DELETE FROM essay_revision_name
      WHERE content_item_id = ? AND revision_number = ? AND name = ?`,
    [essayId, revisionNumber, name],
  );
}

/** Each named version's names, oldest name first. */
export async function listRevisionNames(
  db: Pool | PoolConnection,
  essayId: number,
): Promise<Map<number, string[]>> {
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT revision_number, name FROM essay_revision_name
      WHERE content_item_id = ? ORDER BY revision_number, created_at, name`,
    [essayId],
  );
  const names = new Map<number, string[]>();
  for (const row of rows) {
    const number = Number(row.revision_number);
    names.set(number, [...(names.get(number) ?? []), String(row.name)]);
  }
  return names;
}

/**
 * Gives the last saved version of every text in a manuscript the same name.
 *
 * What is sent to a committee is the whole of it, and a name put on each
 * chapter by hand is one that gets forgotten on the ninth.
 */
export async function nameWholeManuscript(
  db: Pool | PoolConnection,
  manuscriptId: number,
  name: string,
): Promise<number> {
  const tidied = tidy(name);
  if (tidied === '') return 0;
  const latest = await queryRows<RowDataPacket>(
    db,
    `SELECT r.content_item_id, MAX(r.revision_number) AS revision_number
       FROM manuscript_section ms
       JOIN essay_revision r ON r.content_item_id = ms.content_item_id
      WHERE ms.manuscript_item_id = ?
      GROUP BY r.content_item_id`,
    [manuscriptId],
  );
  if (latest.length === 0) return 0;
  await execute(
    db,
    `INSERT INTO essay_revision_name (content_item_id, revision_number, name)
     VALUES ${latest.map(() => '(?, ?, ?)').join(', ')}
     ON DUPLICATE KEY UPDATE name = VALUES(name)`,
    latest.flatMap((row) => [Number(row.content_item_id), Number(row.revision_number), tidied]),
  );
  return latest.length;
}
