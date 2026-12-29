/**
 * Mentions and citations as projections of prose.
 *
 * `rebuildReferences` is the only thing that writes the `mention` and
 * `citation` tables for an item, and it runs in the same transaction as the
 * save that changed the text. Nothing edits these rows by hand.
 *
 * That is what makes "everywhere this person is mentioned" trustworthy: the
 * listing is derived from the prose and cannot drift from it. It also means a
 * reference removed from an essay disappears from the target's page
 * immediately, with no reconciliation step to forget to run.
 *
 * Backlink reads are visibility-filtered on the *citing* item: a private essay
 * mentioning a public person must not appear on that person's public page.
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
import {
  ANONYMOUS,
  canView,
  visibilityFilter,
  type Viewer,
  type Visibility,
} from './visibility.js';
import { blockAnchorsFor, WITHHELD_LABEL } from './markdown.js';
import { rebuildClaimPlaces } from './claims.js';
import { bringMarkNotes, rebuildMarks } from './writing-marks.js';
import {
  extractContext,
  parseReferences,
  referenceHref,
  targetKind,
  type ParsedReference,
} from './references.js';

export interface ResolvedTargetRow {
  id: number;
  kind: string;
  slug: string;
  title: string;
  visibility: 'private' | 'public';
}

/**
 * Looks up every distinct reference target in one query.
 *
 * No visibility filter here: resolution must find the row so the renderer can
 * decide between a link and plain text. The viewer check happens at render
 * time, in one place.
 */
export async function resolveTargets(
  db: Pool | PoolConnection,
  references: readonly ParsedReference[],
): Promise<Map<string, ResolvedTargetRow>> {
  const wanted = new Map<string, { kind: string; slug: string }>();
  for (const reference of references) {
    const kind = targetKind(reference.kind);
    wanted.set(`${kind}:${reference.slug}`, { kind, slug: reference.slug });
  }
  if (wanted.size === 0) return new Map();

  // One placeholder pair per target. Only "(?, ?)" repetitions are written
  // into the SQL; every value is bound.
  const pairs = [...wanted.values()];
  const placeholders = pairs.map(() => '(?, ?)').join(', ');
  const params = pairs.flatMap((entry) => [entry.kind, entry.slug]);

  const rows = await queryRows<RowDataPacket & ResolvedTargetRow>(
    db,
    `SELECT id, kind, slug, title, visibility
       FROM content_item
      WHERE (kind, slug) IN (${placeholders})`,
    params,
  );

  return new Map(rows.map((row) => [`${row.kind}:${row.slug}`, row]));
}

/**
 * What the targets are called and who may see them now, held still until this
 * transaction ends.
 *
 * A plain read answers from when the transaction began. A withdrawal committed
 * since would be missed here, and this save's rows would not yet exist for that
 * withdrawal to refresh, so the title would be stored after all. The rows about
 * to be written take the same locks for their foreign keys.
 */
async function holdTargets(
  connection: PoolConnection,
  targets: ReadonlyMap<string, ResolvedTargetRow>,
): Promise<Map<string, ResolvedTargetRow>> {
  if (targets.size === 0) return new Map();
  const ids = [...targets.values()].map((row) => row.id);
  const rows = await queryRows<RowDataPacket & ResolvedTargetRow>(
    connection,
    // Without the hint a small table may be scanned, which locks all of it.
    `SELECT id, kind, slug, title, visibility
       FROM content_item FORCE INDEX (PRIMARY)
      WHERE id IN (${ids.map(() => '?').join(', ')})
        FOR SHARE`,
    ids,
  );
  return new Map(rows.map((row) => [`${row.kind}:${row.slug}`, row]));
}

export interface RebuildResult {
  mentions: number;
  citations: number;
  /** References whose target does not exist, for the operator to fix. */
  unresolved: { kind: string; slug: string }[];
  /** Cited sources that are still private, warned about before publishing. */
  privateCitations: { slug: string; title: string }[];
}

/**
 * Rebuilds the projections for one item from its prose.
 *
 * Must be called inside the same transaction as the write that changed
 * `markdown`, so the rows and the text can never disagree. `reason` is
 * 'refresh' when the text is as it was and only its rows are derived again.
 */
export async function rebuildReferences(
  connection: PoolConnection,
  itemId: number,
  markdown: string,
  reason: 'save' | 'refresh' = 'save',
): Promise<RebuildResult> {
  await rebuildMarks(connection, itemId, markdown);
  if (reason === 'save') await bringMarkNotes(connection, itemId, markdown);
  await rebuildClaimPlaces(connection, itemId, markdown);

  const references = parseReferences(markdown);
  const targets = await holdTargets(connection, await resolveTargets(connection, references));

  // Which paragraph each reference sits in, so a backlink can land on the
  // sentence that named the target rather than the top of the page. Computed
  // from the same block numbering the renderer emits as `id="pN"`, and stored
  // here rather than derived on read because this is the only moment the text
  // and the row are guaranteed to be the same version.
  const anchors = blockAnchorsFor(
    markdown,
    references.map((reference) => reference.index),
  );

  // Titles let a reference with no display text read as its subject's name in
  // the context snippet, rather than as a de-hyphenated slug.
  //
  // Only a **public** target's title goes in. This snippet is stored, and it is
  // shown on the page of every item the citing prose names -- so a sentence
  // that names a private person and a public one would otherwise print the
  // private one's catalogue title on the public one's page, to anybody. There
  // is no `Viewer` at this point and there cannot be one: the row is written
  // once and read by everybody, so the only safe question to ask is the one
  // `canView` answers for a visitor.
  //
  // Withheld targets are mapped to the marker rather than left out. Omitting
  // them would fall through to `extractContext`'s own fallback, which is the
  // de-hyphenated slug -- and invariant 2 rules out the slug exactly as it
  // rules out the title.
  const titles = new Map(
    [...targets].map(([key, row]) => [
      key,
      canView(ANONYMOUS, row.visibility) ? row.title : `[${WITHHELD_LABEL}]`,
    ]),
  );

  // Replace wholesale rather than diff: the text is the truth, and a diff
  // would be a second place for the two to fall out of step.
  await execute(connection, 'DELETE FROM mention WHERE from_item_id = ?', [itemId]);
  await execute(connection, 'DELETE FROM citation WHERE citing_item_id = ?', [itemId]);

  const unresolved: { kind: string; slug: string }[] = [];
  const privateCitations: { slug: string; title: string }[] = [];
  const occurrences = new Map<number, number>();
  let mentions = 0;
  let citations = 0;
  let citationOrder = 0;

  for (const [position, reference] of references.entries()) {
    const target = targets.get(`${targetKind(reference.kind)}:${reference.slug}`);
    if (target === undefined) {
      unresolved.push({ kind: targetKind(reference.kind), slug: reference.slug });
      continue;
    }

    // An item referring to itself is not a mention; the schema forbids it and
    // it would only produce a self-link.
    if (target.id === itemId) continue;

    if (reference.kind === 'cite') {
      await execute(
        connection,
        `INSERT INTO citation (citing_item_id, source_item_id, label, locator, sort_order)
         VALUES (?, ?, ?, ?, ?)`,
        [
          itemId,
          target.id,
          reference.argument === undefined ? null : 'page',
          reference.argument ?? null,
          citationOrder,
        ],
      );
      citationOrder += 1;
      citations += 1;
      if (target.visibility !== 'public') {
        privateCitations.push({ slug: target.slug, title: target.title });
      }
      continue;
    }

    const occurrence = occurrences.get(target.id) ?? 0;
    occurrences.set(target.id, occurrence + 1);

    await execute(
      connection,
      `INSERT INTO mention
         (from_item_id, to_item_id, occurrence, block_index, anchor_text, context)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        itemId,
        target.id,
        occurrence,
        anchors[position] ?? null,
        // Unlike the context snippet, this one is safe as the title: it names
        // the row's own target, and a backlink list carrying it is only ever
        // rendered on that target's page -- which a reader who may not see the
        // target cannot open at all.
        (reference.argument ?? target.title).slice(0, 500),
        extractContext(markdown, reference, { titles }).slice(0, 1000),
      ],
    );
    mentions += 1;
  }

  return { mentions, citations, unresolved, privateCitations };
}

// --- Backlinks -------------------------------------------------------------

export interface Backlink {
  itemId: number;
  kind: string;
  slug: string;
  title: string;
  /**
   * Where to read it. Carries a `#pN` fragment when the first mention's
   * paragraph is known, so the link lands on the sentence rather than the top
   * of a long essay.
   */
  href: string;
  /** How the prose named the target at its first occurrence here. */
  anchorText: string;
  context: string | null;
  occurrences: number;
  /** 1-based top-level block of the citing prose, or null for older rows. */
  blockIndex: number | null;
}

/** A backlink's URL, pointing at the paragraph when one is recorded. */
export function backlinkHref(kind: string, slug: string, blockIndex: number | null): string {
  const base = referenceHref(kind, slug);
  return blockIndex === null ? base : `${base}#p${blockIndex}`;
}

/**
 * Everywhere an item is mentioned, restricted to what the viewer may see.
 *
 * This is the query behind "connect them to an individual, then see the other
 * places they have been mentioned". The filter is on the *citing* item, so a
 * private essay never surfaces on a public entity's page -- not its title, not
 * its slug, and not a context snippet quoting it.
 */
export async function listMentionsOf(
  db: Pool | PoolConnection,
  itemId: number,
  viewer: Viewer,
  limit = 200,
): Promise<Backlink[]> {
  const visible = visibilityFilter(viewer, 'ci');

  const rows = await queryRows<
    RowDataPacket & {
      item_id: number;
      kind: string;
      slug: string;
      title: string;
      anchor_text: string;
      context: string | null;
      occurrences: number;
      block_index: number | null;
    }
  >(
    db,
    // Joining the occurrence-0 row gives the FIRST mention's wording and
    // context. An aggregate such as MIN() would pick alphabetically, which
    // shows the reader a sentence from the middle of the piece for no reason.
    // Its block index comes from the same row, so the quoted sentence and the
    // paragraph the link opens are the same one.
    `SELECT ci.id AS item_id, ci.kind, ci.slug, ci.title,
            first_mention.anchor_text AS anchor_text,
            first_mention.context AS context,
            first_mention.block_index AS block_index,
            COUNT(*) AS occurrences
       FROM mention m
       JOIN content_item ci ON ci.id = m.from_item_id
       JOIN mention first_mention
         ON first_mention.from_item_id = m.from_item_id
        AND first_mention.to_item_id = m.to_item_id
        AND first_mention.occurrence = 0
      WHERE m.to_item_id = ? AND ${visible.sql}
      GROUP BY ci.id, ci.kind, ci.slug, ci.title,
               first_mention.anchor_text, first_mention.context,
               first_mention.block_index
      ORDER BY ci.title ASC
      ${limitOffsetClause(Math.min(Math.max(Math.trunc(limit), 1), 500))}`,
    [itemId, ...visible.params],
  );

  return rows.map((row) => {
    const blockIndex = row.block_index === null ? null : Number(row.block_index);
    return {
      itemId: row.item_id,
      kind: row.kind,
      slug: row.slug,
      title: row.title,
      href: backlinkHref(row.kind, row.slug, blockIndex),
      anchorText: row.anchor_text,
      context: row.context,
      occurrences: Number(row.occurrences),
      blockIndex,
    };
  });
}

/** How many visible items mention this one. Used for listings and the graph. */
export async function countMentionsOf(
  db: Pool | PoolConnection,
  itemId: number,
  viewer: Viewer,
): Promise<number> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { total: number }>(
    db,
    `SELECT COUNT(DISTINCT m.from_item_id) AS total
       FROM mention m
       JOIN content_item ci ON ci.id = m.from_item_id
      WHERE m.to_item_id = ? AND ${visible.sql}`,
    [itemId, ...visible.params],
  );
  return Number(rows[0]?.total ?? 0);
}

/** Items this one refers to, for "also discussed here" navigation. */
export async function listMentionsFrom(
  db: Pool | PoolConnection,
  itemId: number,
  viewer: Viewer,
): Promise<Backlink[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<
    RowDataPacket & {
      item_id: number;
      kind: string;
      slug: string;
      title: string;
      anchor_text: string;
      occurrences: number;
    }
  >(
    db,
    `SELECT ci.id AS item_id, ci.kind, ci.slug, ci.title,
            MIN(m.anchor_text) AS anchor_text,
            COUNT(*) AS occurrences
       FROM mention m
       JOIN content_item ci ON ci.id = m.to_item_id
      WHERE m.from_item_id = ? AND ${visible.sql}
      GROUP BY ci.id, ci.kind, ci.slug, ci.title
      ORDER BY ci.kind ASC, ci.title ASC`,
    [itemId, ...visible.params],
  );

  return rows.map((row) => ({
    itemId: row.item_id,
    kind: row.kind,
    slug: row.slug,
    title: row.title,
    // The target's own page, not a paragraph of this one: the anchor belongs
    // to the prose that did the mentioning, which is where the reader already
    // is.
    href: referenceHref(row.kind, row.slug),
    anchorText: row.anchor_text,
    context: null,
    occurrences: Number(row.occurrences),
    blockIndex: null,
  }));
}

/** One place in an item's prose where a source is used. */
export interface SourceUsePlace {
  /** The page or folio given, or null when none was. */
  locator: string | null;
  /** False for a link to the source's own page, which is not a footnote. */
  cited: boolean;
  blockIndex: number | null;
  href: string;
}

export interface SourceUse {
  id: number;
  kind: string;
  slug: string;
  title: string;
  visibility: Visibility;
  href: string;
  places: SourceUsePlace[];
}

/**
 * Every item that cites or links to a source, and where in it.
 *
 * Restricted to what the viewer may see, on the *citing* item: a private essay
 * citing a public source must not appear on that source's public page.
 *
 * The projections say which items; the paragraphs are read from the prose, in
 * the numbering the page itself uses. An item whose prose no longer names the
 * source is still listed, with no places, because its row still holds.
 */
export async function listUsesOfSource(
  db: Pool | PoolConnection,
  source: { id: number; slug: string },
  viewer: Viewer,
): Promise<SourceUse[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const proseColumns = PROSE_SOURCES.map(({ table, column }) => `${table}.${column}`);
  const rows = await queryRows<
    RowDataPacket & {
      id: number;
      kind: string;
      slug: string;
      title: string;
      visibility: Visibility;
      prose: string | null;
    }
  >(
    db,
    `SELECT ci.id, ci.kind, ci.slug, ci.title, ci.visibility,
            COALESCE(${proseColumns.join(', ')}) AS prose
       FROM content_item ci
       ${PROSE_SOURCES.map(
         ({ table }) => `LEFT JOIN ${table} ON ${table}.content_item_id = ci.id`,
       ).join('\n       ')}
      WHERE ci.id IN (SELECT citing_item_id FROM citation WHERE source_item_id = ?
                       UNION
                      SELECT from_item_id FROM mention WHERE to_item_id = ?)
        AND ${visible.sql}
      ORDER BY ci.title ASC, ci.id ASC`,
    [source.id, source.id, ...visible.params],
  );

  return rows.map((row) => {
    const prose = row.prose ?? '';
    const references = parseReferences(prose).filter(
      (reference) => targetKind(reference.kind) === 'source' && reference.slug === source.slug,
    );
    const anchors = blockAnchorsFor(
      prose,
      references.map((reference) => reference.index),
    );
    return {
      id: row.id,
      kind: row.kind,
      slug: row.slug,
      title: row.title,
      visibility: row.visibility,
      href: referenceHref(row.kind, row.slug),
      places: references.map((reference, position) => {
        const cited = reference.kind === 'cite';
        const blockIndex = anchors[position] ?? null;
        return {
          locator: cited ? (reference.argument ?? null) : null,
          cited,
          blockIndex,
          href: backlinkHref(row.kind, row.slug, blockIndex),
        };
      }),
    };
  });
}

/**
 * Items blocking deletion of this one, because their prose still names it.
 *
 * The `mention` and `citation` foreign keys are RESTRICT, so the database
 * would refuse the delete anyway; this turns that into a message naming what
 * to edit. Deliberately NOT visibility-filtered: the operator is the only
 * caller, and a private essay is exactly the one they would otherwise not
 * think to look in.
 */
export async function listReferencesBlockingDeletion(
  db: Pool | PoolConnection,
  itemId: number,
): Promise<{ kind: string; slug: string; title: string; relation: 'mention' | 'citation' }[]> {
  const rows = await queryRows<
    RowDataPacket & { kind: string; slug: string; title: string; relation: 'mention' | 'citation' }
  >(
    db,
    `SELECT ci.kind, ci.slug, ci.title, 'mention' AS relation
       FROM mention m JOIN content_item ci ON ci.id = m.from_item_id
      WHERE m.to_item_id = ?
      UNION
     SELECT ci.kind, ci.slug, ci.title, 'citation' AS relation
       FROM citation c JOIN content_item ci ON ci.id = c.citing_item_id
      WHERE c.source_item_id = ?
      ORDER BY title ASC`,
    [itemId, itemId],
  );
  return rows;
}

/**
 * Every table whose column holds reference-bearing prose.
 *
 * The same four the entity specs and the search module name, written here
 * because a reprojection has to reach all of them or it silently cleans only
 * part of the corpus. Table and column names are constants in this module and
 * never come from a request.
 */
const PROSE_SOURCES: readonly { table: string; column: string }[] = Object.freeze([
  { table: 'essay_detail', column: 'body_markdown' },
  { table: 'artifact_detail', column: 'transcription' },
  { table: 'agent_detail', column: 'biography' },
  { table: 'event_detail', column: 'body_markdown' },
]);

export interface ReprojectSummary {
  items: number;
  mentions: number;
  citations: number;
  /** Items whose rebuild failed. Their old rows stand until the next run. */
  failed: { id: number; error: unknown }[];
}

interface ProseItem {
  id: number;
  table: string;
  column: string;
}

/** Every item with a prose column, or the ones given, in one fixed order. */
async function listProseItems(pool: Pool, only?: ReadonlySet<number>): Promise<ProseItem[]> {
  const items: ProseItem[] = [];
  for (const source of PROSE_SOURCES) {
    const rows = await queryRows<RowDataPacket & { content_item_id: number }>(
      pool,
      `SELECT content_item_id FROM ${source.table} ORDER BY content_item_id ASC`,
    );
    for (const row of rows) {
      const id = Number(row.content_item_id);
      if (only === undefined || only.has(id)) items.push({ id, ...source });
    }
  }
  return items;
}

/**
 * Rebuilds each item's rows from its own prose, through the same function as a
 * save, so there is still only one thing that writes these tables.
 *
 * Each item is its own transaction, taking the same `FOR UPDATE` lock on the
 * `content_item` row that a save takes, and re-reading the prose inside it. A
 * save landing mid-run therefore either precedes this item's rebuild or
 * follows it, and cannot be half-overwritten by prose read before it started.
 *
 * One item failing does not stop the rest: a title left on a public page
 * because an unrelated essay was locked is the failure this exists to prevent.
 */
async function reprojectItems(
  pool: Pool,
  items: readonly ProseItem[],
  onItem?: (done: number, total: number) => void,
): Promise<ReprojectSummary> {
  const summary: ReprojectSummary = { items: 0, mentions: 0, citations: 0, failed: [] };

  for (const entry of items) {
    try {
      const result = await withTransaction(pool, async (connection) => {
        // The same lock a save holds, so the two serialise rather than racing.
        const locked = await queryOne<RowDataPacket & { id: number }>(
          connection,
          'SELECT id FROM content_item WHERE id = ? FOR UPDATE',
          [entry.id],
        );
        if (locked === null) return null;

        const row = await queryOne<RowDataPacket & { prose: string | null }>(
          connection,
          `SELECT ${entry.column} AS prose FROM ${entry.table} WHERE content_item_id = ?`,
          [entry.id],
        );
        if (row === null) return null;

        return rebuildReferences(connection, entry.id, row.prose ?? '', 'refresh');
      });

      if (result === null) continue;
      summary.items += 1;
      summary.mentions += result.mentions;
      summary.citations += result.citations;
    } catch (error) {
      summary.failed.push({ id: entry.id, error });
    }
    onItem?.(summary.items + summary.failed.length, items.length);
  }

  return summary;
}

/**
 * Rebuilds `mention` and `citation` for every item that has prose.
 *
 * A stored sentence prints the titles its references had when it was written.
 * `changeItem` and `refreshItemsNaming` keep that current for every change made
 * through the application. This reaches what they cannot: a change to how the
 * rows are derived, a title the worker updated from Zotero, a restored backup,
 * and a refresh that failed. It runs nightly and as `admin reproject`.
 */
export async function reprojectAll(
  pool: Pool,
  onItem?: (done: number, total: number) => void,
): Promise<ReprojectSummary> {
  return reprojectItems(pool, await listProseItems(pool), onItem);
}

/**
 * Rebuilds the items whose prose names this one.
 *
 * A stored sentence is shown on the page of everything it names, so an item's
 * title is on pages other than its own. Call it after a change to the title or
 * the visibility has been committed, not inside that transaction: a rebuild
 * waiting on somebody else's save must never undo a withdrawal.
 */
export async function refreshItemsNaming(pool: Pool, itemId: number): Promise<void> {
  const rows = await queryRows<RowDataPacket & { from_item_id: number }>(
    pool,
    // Citations print no title in a sentence, so `mention` is the whole list.
    'SELECT DISTINCT from_item_id FROM mention WHERE to_item_id = ?',
    [itemId],
  );
  if (rows.length === 0) return;

  const naming = new Set(rows.map((row) => Number(row.from_item_id)));
  const { failed } = await reprojectItems(pool, await listProseItems(pool, naming));
  if (failed.length > 0) {
    throw new Error(
      `item ${itemId} was saved, but its title may still show in sentences from ` +
        `item ${failed.map((failure) => failure.id).join(', ')} until the nightly run`,
      { cause: failed[0]?.error },
    );
  }
}

/**
 * Runs a save of an existing item, then refreshes the sentences that name it
 * if the save changed what they may print.
 *
 * Every function that updates a `content_item` title or visibility uses this in
 * place of `withTransaction`.
 */
export async function changeItem<T>(
  pool: Pool,
  itemId: number,
  save: (connection: PoolConnection) => Promise<T>,
): Promise<T> {
  const printed = (): Promise<(RowDataPacket & { title: string; visibility: Visibility }) | null> =>
    queryOne(pool, 'SELECT title, visibility FROM content_item WHERE id = ?', [itemId]);

  const before = await printed();
  const result = await withTransaction(pool, save);
  const after = await printed();

  if (before?.title !== after?.title || before?.visibility !== after?.visibility) {
    await refreshItemsNaming(pool, itemId);
  }
  return result;
}
