/**
 * Links between a source and what it is useful for.
 *
 * A source can be kept with a chapter or linked to a person, organization,
 * place or event. The writing screen uses both to decide what to show beside
 * the text. It can also be marked not relevant to one chapter, which stops it
 * being suggested there and nowhere else.
 *
 * These are private working notes. No public page reads them, which is why
 * they carry no visibility of their own; the reads still take a `Viewer`,
 * because what they return is content items.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryOne, queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { visibilityFilter, type Viewer } from './visibility.js';

/** What a source can be linked to. An essay is "kept with this chapter". */
export const SOURCE_LINK_KINDS = ['person', 'organization', 'place', 'event', 'essay'] as const;
export type SourceLinkKind = (typeof SOURCE_LINK_KINDS)[number];

export function isSourceLinkKind(value: unknown): value is SourceLinkKind {
  return typeof value === 'string' && (SOURCE_LINK_KINDS as readonly string[]).includes(value);
}

export type SourceLinkRelation = 'linked' | 'hidden';

export interface LinkedItem {
  id: number;
  kind: string;
  slug: string;
  title: string;
}

async function kindOf(db: Pool | PoolConnection, id: number): Promise<string | null> {
  const row = await queryOne<RowDataPacket & { kind: string }>(
    db,
    'SELECT kind FROM content_item WHERE id = ?',
    [id],
  );
  return row?.kind ?? null;
}

/**
 * Records one link, replacing whatever was recorded for the pair before.
 *
 * Returns false when either end is missing or is the wrong kind of thing. Only
 * an essay can hide a source: "not relevant" is about one chapter's
 * suggestions and means nothing on a person.
 */
export async function setSourceLink(
  db: Pool | PoolConnection,
  sourceId: number,
  targetId: number,
  relation: SourceLinkRelation,
): Promise<boolean> {
  if ((await kindOf(db, sourceId)) !== 'source') return false;
  const kind = await kindOf(db, targetId);
  if (!isSourceLinkKind(kind)) return false;
  if (relation === 'hidden' && kind !== 'essay') return false;

  await execute(
    db,
    `INSERT INTO source_link (source_item_id, target_item_id, relation)
     VALUES (?, ?, ?) AS incoming
     ON DUPLICATE KEY UPDATE relation = incoming.relation`,
    [sourceId, targetId, relation],
  );
  return true;
}

export async function clearSourceLink(
  db: Pool | PoolConnection,
  sourceId: number,
  targetId: number,
): Promise<boolean> {
  const result = await execute(
    db,
    'DELETE FROM source_link WHERE source_item_id = ? AND target_item_id = ?',
    [sourceId, targetId],
  );
  return result.affectedRows > 0;
}

/** What one source is linked to, for the source's own edit page. */
export async function listLinksOfSource(
  db: Pool | PoolConnection,
  sourceId: number,
  viewer: Viewer,
): Promise<LinkedItem[]> {
  const visible = visibilityFilter(viewer, 'ci');
  return queryRows<RowDataPacket & LinkedItem>(
    db,
    `SELECT ci.id, ci.kind, ci.slug, ci.title
       FROM source_link sl
       JOIN content_item ci ON ci.id = sl.target_item_id
      WHERE sl.source_item_id = ? AND sl.relation = 'linked' AND ${visible.sql}
      ORDER BY ci.kind ASC, ci.title ASC`,
    [sourceId, ...visible.params],
  );
}

/** Sources linked to one person, organization, place or event. */
export async function listSourcesLinkedTo(
  db: Pool | PoolConnection,
  targetId: number,
  viewer: Viewer,
): Promise<LinkedItem[]> {
  const visible = visibilityFilter(viewer, 'ci');
  return queryRows<RowDataPacket & LinkedItem>(
    db,
    `SELECT ci.id, ci.kind, ci.slug, ci.title
       FROM source_link sl
       JOIN content_item ci ON ci.id = sl.source_item_id
      WHERE sl.target_item_id = ? AND sl.relation = 'linked' AND ${visible.sql}
      ORDER BY ci.title ASC`,
    [targetId, ...visible.params],
  );
}

export interface ExportedSourceLink {
  source: string;
  kind: string;
  target: string;
  relation: SourceLinkRelation;
}

/** Every link, by slug, for the full private export. */
export async function listAllSourceLinks(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<ExportedSourceLink[]> {
  const source = visibilityFilter(viewer, 'src');
  const target = visibilityFilter(viewer, 'tgt');
  return queryRows<RowDataPacket & ExportedSourceLink>(
    db,
    `SELECT src.slug AS source, tgt.kind, tgt.slug AS target, sl.relation
       FROM source_link sl
       JOIN content_item src ON src.id = sl.source_item_id
       JOIN content_item tgt ON tgt.id = sl.target_item_id
      WHERE ${source.sql} AND ${target.sql}
      ORDER BY src.slug ASC, tgt.kind ASC, tgt.slug ASC`,
    [...source.params, ...target.params],
  );
}
