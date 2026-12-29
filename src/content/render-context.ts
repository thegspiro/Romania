/**
 * Resolving the references in a body for one viewer.
 *
 * Used by the published page, by the admin preview and by the essay editor's
 * warnings, so all three agree about what a given reader will actually see.
 * Having one implementation is the point: a preview that resolved references
 * differently from the published page would be worse than no preview.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { parseStoredCslItem } from '../citations/csl.js';
import {
  citableCsl,
  governmentRecordFromRow,
  governmentSelectColumns,
} from './government-records.js';
import { combinedFootnote, parseTimelineDirectives, type ReferenceTarget } from './markdown.js';
import { parseReferences } from './references.js';
import { resolveTargets } from './mentions.js';
import {
  resolveTimelineDirectives,
  type TimelineDirective,
  type TimelineEntry,
} from './timeline.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';

/**
 * The entries of each timeline block, with the footnotes of each event's own
 * account.
 *
 * The published page, the admin preview and the compiled document all resolve
 * a block here: a preview that showed an event the published page withholds
 * would be worse than no preview. Without a block there is no query.
 */
export async function resolveTimelineBlocks(
  db: Pool | PoolConnection,
  directives: readonly TimelineDirective[],
  viewer: Viewer,
): Promise<Map<string, TimelineEntry[]>> {
  const blocks = await resolveTimelineDirectives(db, directives, viewer);
  const footnotes = await findEventFootnotes(
    db,
    [...blocks.values()].flatMap((entries) => entries.map((entry) => entry.id)),
    viewer,
  );
  return new Map(
    [...blocks].map(([key, entries]) => [
      key,
      entries.map((entry) => ({ ...entry, footnote: footnotes.get(entry.id) ?? '' })),
    ]),
  );
}

/**
 * What the account of each event gives as its sources, as one footnote.
 *
 * It is prose with references still in it: whoever prints it resolves them for
 * its own reader, like any other text.
 */
export async function findEventFootnotes(
  db: Pool | PoolConnection,
  eventIds: readonly number[],
  viewer: Viewer,
): Promise<Map<number, string>> {
  const ids = [...new Set(eventIds)];
  if (ids.length === 0) return new Map();
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { id: number; body_markdown: string }>(
    db,
    `SELECT ci.id, d.body_markdown
       FROM content_item ci
       JOIN event_detail d ON d.content_item_id = ci.id
      WHERE ${visible.sql} AND d.body_markdown IS NOT NULL
        AND ci.id IN (${ids.map(() => '?').join(', ')})`,
    [...visible.params, ...ids],
  );
  return new Map(
    rows
      .map((row): [number, string] => [Number(row.id), combinedFootnote(String(row.body_markdown))])
      .filter(([, footnote]) => footnote !== ''),
  );
}

/** The footnotes a set of timeline blocks will print, for reading what they cite. */
export function timelineFootnotes(
  timelines: ReadonlyMap<string, readonly TimelineEntry[]>,
): string[] {
  return [...timelines.values()].flatMap((entries) =>
    entries.flatMap((entry) => (entry.footnote ? [entry.footnote] : [])),
  );
}

/**
 * Everything `renderProse` needs to know about a body, for one viewer.
 *
 * The timelines come first because their footnotes name sources that the body
 * itself does not.
 */
export async function resolveProse(
  db: Pool | PoolConnection,
  markdown: string,
  viewer: Viewer,
): Promise<{
  targets: Map<string, ReferenceTarget>;
  timelines: Map<string, TimelineEntry[]>;
}> {
  const timelines = await resolveTimelineBlocks(db, parseTimelineDirectives(markdown), viewer);
  const texts = [markdown, ...timelineFootnotes(timelines)];
  return { targets: await resolveForRender(db, texts.join('\n\n'), viewer), timelines };
}

export async function resolveForRender(
  db: Pool | PoolConnection,
  markdown: string,
  viewer: Viewer,
): Promise<Map<string, ReferenceTarget>> {
  const rows = await resolveTargets(db, parseReferences(markdown));

  // Citations need the bibliographic record to render a footnote; nothing
  // else does, so only sources are fetched.
  const sourceIds = [...rows.values()].filter((row) => row.kind === 'source').map((row) => row.id);
  const csl = new Map<number, ReturnType<typeof parseStoredCslItem>>();

  if (sourceIds.length > 0) {
    const placeholders = sourceIds.map(() => '?').join(', ');
    const cslRows = await queryRows<RowDataPacket & { content_item_id: number; csl_json: unknown }>(
      db,
      `SELECT sd.content_item_id, sd.csl_json, ${governmentSelectColumns('gr')}
         FROM source_detail sd
         LEFT JOIN source_government_record gr ON gr.content_item_id = sd.content_item_id
        WHERE sd.content_item_id IN (${placeholders})`,
      sourceIds,
    );
    for (const row of cslRows) {
      csl.set(
        Number(row.content_item_id),
        citableCsl(parseStoredCslItem(row.csl_json), governmentRecordFromRow(row)),
      );
    }
  }

  const targets = new Map<string, ReferenceTarget>();
  for (const [key, row] of rows) {
    targets.set(key, {
      id: row.id,
      kind: row.kind,
      slug: row.slug,
      title: row.title,
      // The one decision: may this viewer see the target at all? Everything
      // the renderer does about links, titles and footnotes follows from it.
      visible: isAdmin(viewer) || row.visibility === 'public',
      csl: csl.get(row.id),
    });
  }

  return targets;
}
