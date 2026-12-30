/**
 * Items named in the same paragraph, and how often.
 *
 * Every mention records the paragraph of the citing prose it sits in
 * (`block_index`, the numbering `renderProse` prints as `id="pN"`). Two
 * mentions in one paragraph of one text are two items somebody wrote about
 * together -- in a cable's transcription, a biography, a chapter. Nobody typed
 * that as a relationship, which is exactly why it is worth counting: a pair
 * that keeps turning up side by side and has no relationship recorded between
 * them is a question the corpus is asking.
 *
 * It is a reading, never a claim, and it is kept apart from the graph walk for
 * that reason. Nothing here adds an item to a drawing or a route; it only
 * counts between items already known, or lists the ones that share paragraphs
 * with one item. Being named together is not being connected.
 *
 * **Visibility is applied to all three ends of every pair**: the citing item,
 * and both items it names. A mention is exactly as visible as the item whose
 * prose holds it, so a private chapter naming two public people contributes
 * nothing for a visitor -- not a count, not a paragraph.
 *
 * A mention written before `block_index` existed has none and is not counted:
 * a pair is only "in the same paragraph" when both paragraphs are known.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { limitOffsetClause, queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { visibilityFilter, type Viewer } from './visibility.js';
import { referenceHref } from './references.js';
import { backlinkHref } from './mentions.js';

/** Where two items are named together, as a link to the paragraph. */
export interface SharedParagraph {
  title: string;
  href: string;
}

export interface NamedTogetherPair {
  /** The lower id first, so a pair has one spelling. */
  a: number;
  b: number;
  paragraphs: number;
  /** How many different texts the paragraphs are in. */
  texts: number;
}

export interface OftenNamedWith {
  id: number;
  kind: string;
  slug: string;
  title: string;
  href: string;
  paragraphs: number;
  texts: number;
  /** True when any relationship the viewer may see joins the two. */
  recorded: boolean;
  /** A few of the paragraphs, nearest the top of each text first. */
  examples: SharedParagraph[];
}

/** Kinds a pair is counted between. Writing names things; it is not named. */
const COUNTED_KINDS = ['person', 'organization', 'place', 'event', 'artifact'] as const;
const EXAMPLES = 3;
const BATCH = 400;

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

/**
 * The pairs among `ids` that share at least `minimum` paragraphs.
 *
 * For the drawing: it joins items that are already on it and adds none.
 */
export async function namedTogetherAmong(
  db: Pool | PoolConnection,
  ids: readonly number[],
  viewer: Viewer,
  minimum = 1,
): Promise<NamedTogetherPair[]> {
  const unique = [...new Set(ids)].slice(0, BATCH);
  if (unique.length < 2) return [];

  const text = visibilityFilter(viewer, 'txt');
  const first = visibilityFilter(viewer, 'ia');
  const second = visibilityFilter(viewer, 'ib');
  const kinds = placeholders(COUNTED_KINDS);

  const rows = await queryRows<
    RowDataPacket & { a: number; b: number; paragraphs: number; texts: number }
  >(
    db,
    `SELECT a.to_item_id AS a, b.to_item_id AS b,
            COUNT(DISTINCT a.from_item_id, a.block_index) AS paragraphs,
            COUNT(DISTINCT a.from_item_id) AS texts
       FROM mention a
       JOIN mention b
         ON b.from_item_id = a.from_item_id
        AND b.block_index = a.block_index
        AND b.to_item_id > a.to_item_id
       JOIN content_item txt ON txt.id = a.from_item_id
       JOIN content_item ia ON ia.id = a.to_item_id
       JOIN content_item ib ON ib.id = b.to_item_id
      WHERE a.to_item_id IN (${placeholders(unique)})
        AND b.to_item_id IN (${placeholders(unique)})
        AND a.block_index IS NOT NULL
        AND ia.kind IN (${kinds}) AND ib.kind IN (${kinds})
        AND ${text.sql} AND ${first.sql} AND ${second.sql}
      GROUP BY a.to_item_id, b.to_item_id
     HAVING paragraphs >= ?
      ORDER BY a.to_item_id, b.to_item_id`,
    [
      ...unique,
      ...unique,
      ...COUNTED_KINDS,
      ...COUNTED_KINDS,
      ...text.params,
      ...first.params,
      ...second.params,
      Math.max(1, Math.trunc(minimum)),
    ],
  );

  return rows.map((row) => ({
    a: Number(row.a),
    b: Number(row.b),
    paragraphs: Number(row.paragraphs),
    texts: Number(row.texts),
  }));
}

/**
 * The items most often named in the same paragraph as this one.
 *
 * Each says whether a relationship between the two has been recorded, so the
 * list doubles as the gaps: "named together in nine paragraphs, nothing
 * recorded". It points; the operator decides what, if anything, joins them.
 */
export async function listOftenNamedWith(
  db: Pool | PoolConnection,
  itemId: number,
  viewer: Viewer,
  limit = 15,
): Promise<OftenNamedWith[]> {
  const text = visibilityFilter(viewer, 'txt');
  const other = visibilityFilter(viewer, 'other');
  const kinds = placeholders(COUNTED_KINDS);

  const rows = await queryRows<
    RowDataPacket & {
      id: number;
      kind: string;
      slug: string;
      title: string;
      paragraphs: number;
      texts: number;
    }
  >(
    db,
    `SELECT other.id, other.kind, other.slug, other.title,
            COUNT(DISTINCT a.from_item_id, a.block_index) AS paragraphs,
            COUNT(DISTINCT a.from_item_id) AS texts
       FROM mention a
       JOIN mention b
         ON b.from_item_id = a.from_item_id
        AND b.block_index = a.block_index
        AND b.to_item_id <> a.to_item_id
       JOIN content_item txt ON txt.id = a.from_item_id
       JOIN content_item other ON other.id = b.to_item_id
      WHERE a.to_item_id = ?
        AND a.block_index IS NOT NULL
        AND other.kind IN (${kinds})
        AND ${text.sql} AND ${other.sql}
      GROUP BY other.id, other.kind, other.slug, other.title
      ORDER BY paragraphs DESC, texts DESC, other.title ASC, other.id ASC
      ${limitOffsetClause(Math.min(Math.max(Math.trunc(limit), 1), 100))}`,
    [itemId, ...COUNTED_KINDS, ...text.params, ...other.params],
  );
  if (rows.length === 0) return [];

  const otherIds = rows.map((row) => Number(row.id));
  const [recorded, examples] = await Promise.all([
    recordedBetween(db, itemId, otherIds, viewer),
    sharedParagraphs(db, itemId, otherIds, viewer),
  ]);

  return rows.map((row) => ({
    id: Number(row.id),
    kind: String(row.kind),
    slug: String(row.slug),
    title: String(row.title),
    href: referenceHref(String(row.kind), String(row.slug)),
    paragraphs: Number(row.paragraphs),
    texts: Number(row.texts),
    recorded: recorded.has(Number(row.id)),
    examples: examples.get(Number(row.id)) ?? [],
  }));
}

/** Which of `others` have a relationship with `itemId` the viewer may see. */
async function recordedBetween(
  db: Pool | PoolConnection,
  itemId: number,
  others: readonly number[],
  viewer: Viewer,
): Promise<Set<number>> {
  const edge = visibilityFilter(viewer, 'r');
  const list = placeholders(others);
  const rows = await queryRows<RowDataPacket & { other_id: number }>(
    db,
    `SELECT CASE WHEN r.from_item_id = ? THEN r.to_item_id ELSE r.from_item_id END AS other_id
       FROM relationship r
      WHERE ((r.from_item_id = ? AND r.to_item_id IN (${list}))
          OR (r.to_item_id = ? AND r.from_item_id IN (${list})))
        AND ${edge.sql}`,
    [itemId, itemId, ...others, itemId, ...others, ...edge.params],
  );
  return new Set(rows.map((row) => Number(row.other_id)));
}

/** A few paragraphs where the item and each of `others` are named together. */
async function sharedParagraphs(
  db: Pool | PoolConnection,
  itemId: number,
  others: readonly number[],
  viewer: Viewer,
): Promise<Map<number, SharedParagraph[]>> {
  const text = visibilityFilter(viewer, 'txt');
  const rows = await queryRows<
    RowDataPacket & {
      other_id: number;
      kind: string;
      slug: string;
      title: string;
      block_index: number;
    }
  >(
    db,
    `SELECT DISTINCT b.to_item_id AS other_id, txt.id AS text_id, txt.kind, txt.slug, txt.title,
              a.block_index
       FROM mention a
       JOIN mention b
         ON b.from_item_id = a.from_item_id
        AND b.block_index = a.block_index
       JOIN content_item txt ON txt.id = a.from_item_id
      WHERE a.to_item_id = ?
        AND b.to_item_id IN (${placeholders(others)})
        AND a.block_index IS NOT NULL
        AND ${text.sql}
      ORDER BY b.to_item_id, txt.title, text_id, a.block_index`,
    [itemId, ...others, ...text.params],
  );

  const out = new Map<number, SharedParagraph[]>();
  for (const row of rows) {
    const id = Number(row.other_id);
    const list = out.get(id) ?? [];
    if (list.length >= EXAMPLES) continue;
    const paragraph = Number(row.block_index);
    list.push({
      title: `${String(row.title)}, paragraph ${paragraph}`,
      href: backlinkHref(String(row.kind), String(row.slug), paragraph),
    });
    out.set(id, list);
  }
  return out;
}
