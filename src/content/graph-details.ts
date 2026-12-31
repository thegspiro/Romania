/**
 * What the drawing says about the items the walk reached: the sources cited in
 * them, the sentences that name them, when and where an event was, and which
 * pieces of writing use them.
 *
 * Kept apart from `buildGraph` because a source is a leaf. Walking on through
 * one would join everybody who appears in the same book, which says something
 * about the book and nothing about them, and "Connected through" would fill up
 * with it.
 *
 * It starts from nodes the walk has already filtered, and every read here
 * applies the viewer's filter again, to both ends of what it reads.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { parseStoredCslItem, sourceByline } from '../citations/csl.js';
import { namedTogetherAmong } from './named-together.js';
import { isEntityKind } from './entities.js';
import type { Graph, GraphEdge, GraphNode } from './graph.js';
import { backlinkHref } from './mentions.js';
import { referenceHref } from './references.js';
import { listEventsByIds } from './timeline.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';

/** Sources beyond this are left off, those cited furthest from the centre first. */
const MAX_SOURCES = 60;

export interface CitingItem {
  id: number;
  title: string;
  href: string;
  /** The pages or folios given, in the order the text gives them. */
  pages: string[];
}

export interface GraphSource {
  id: number;
  title: string;
  href: string;
  /**
   * "Deletant, 1995", with the title after it where that alone would not say
   * which: two works of one year, or no year at all.
   */
  label: string;
  /** Hops from the centre: one more than the nearest item citing it. */
  distance: number;
  citedBy: CitingItem[];
}

export interface GraphSources {
  items: GraphSource[];
  /** The rest, so that an item's own sources are never reported as missing. */
  notDrawn: GraphSource[];
  /** True when there were more than the drawing has room for. */
  truncated: boolean;
}

export interface NodeUse {
  title: string;
  /** Opens at the paragraph when it is known. */
  href: string;
}

export interface DescribedNode extends GraphNode {
  /** What to write under the node. A source goes by its author and year. */
  label: string;
  /** Whether the item's own page has a graph to go to. */
  hasGraph: boolean;
  dateLabel: string | null;
  place: string | null;
  /** Sources cited in the item that the drawing leaves out. */
  otherSources: { label: string; href: string; pages: string[] }[];
  /** The pieces of writing that name this item, or cite it. */
  writing: NodeUse[];
}

export interface DescribedEdge extends Omit<GraphEdge, 'relation'> {
  /**
   * `together` joins two items named in the same paragraph somewhere. It is a
   * reading of the prose, never a claim, and only an administrator is sent it.
   */
  relation: GraphEdge['relation'] | 'cited' | 'together';
  /** For `together`, how many paragraphs and texts name both. */
  paragraphs?: number;
  texts?: number;
  /**
   * For a mention, the sentence, and where to read it. The sentence is for the
   * operator alone: it was stored when the text was saved, and may name
   * something that has been made private since.
   */
  context: string | null;
  href: string | null;
  /** For a citation, the pages given. */
  pages: string[];
}

export interface DescribedGraph extends Omit<Graph, 'nodes' | 'edges'> {
  nodes: DescribedNode[];
  edges: DescribedEdge[];
  sourcesTruncated: boolean;
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

export interface GraphSourceOptions {
  /**
   * Leaves out a source the centre does not cite itself. A chapter's graph is
   * about what the chapter rests on, not about everything its people rest on.
   */
  citedByCentre?: boolean;
}

/** The sources cited in the items of a graph, nearest to the centre first. */
export async function findGraphSources(
  db: Pool | PoolConnection,
  graph: Graph,
  viewer: Viewer,
  options: GraphSourceOptions = {},
): Promise<GraphSources> {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const ids = [...nodes.keys()];
  const citing = visibilityFilter(viewer, 'ci');
  const cited = visibilityFilter(viewer, 'src');

  const rows = await queryRows<
    RowDataPacket & {
      citing_id: number;
      source_id: number;
      locator: string | null;
      slug: string;
      title: string;
      csl_json: unknown;
      issued_year: number | null;
    }
  >(
    db,
    `SELECT c.citing_item_id AS citing_id, c.source_item_id AS source_id, c.locator,
            src.slug, src.title, sd.csl_json, sd.issued_year
       FROM citation c
       JOIN content_item ci ON ci.id = c.citing_item_id
       JOIN content_item src ON src.id = c.source_item_id
       JOIN source_detail sd ON sd.content_item_id = src.id
      WHERE c.citing_item_id IN (${placeholders(ids)}) AND ${citing.sql} AND ${cited.sql}
      ORDER BY c.citing_item_id ASC, c.sort_order ASC, c.id ASC`,
    [...ids, ...citing.params, ...cited.params],
  );

  const found = new Map<number, GraphSource>();
  const undated = new Set<number>();
  for (const row of rows) {
    const node = nodes.get(Number(row.citing_id));
    if (node === undefined) continue;
    const id = Number(row.source_id);

    let source = found.get(id);
    if (source === undefined) {
      source = {
        id,
        title: row.title,
        href: referenceHref('source', row.slug),
        label: sourceByline(parseStoredCslItem(row.csl_json), row.issued_year) || row.title,
        distance: Infinity,
        citedBy: [],
      };
      found.set(id, source);
      if (row.issued_year === null) undated.add(id);
    }
    source.distance = Math.min(source.distance, node.distance + 1);

    let item = source.citedBy.find((entry) => entry.id === node.id);
    if (item === undefined) {
      item = { id: node.id, title: node.title, href: node.href, pages: [] };
      source.citedBy.push(item);
    }
    const page = row.locator?.trim() ?? '';
    if (page !== '' && !item.pages.includes(page)) item.pages.push(page);
  }

  const sharing = new Map<string, number>();
  for (const { label } of found.values()) sharing.set(label, (sharing.get(label) ?? 0) + 1);
  const all = [...found.values()]
    .sort(
      (a, b) =>
        a.distance - b.distance ||
        b.citedBy.length - a.citedBy.length ||
        a.label.localeCompare(b.label) ||
        a.id - b.id,
    )
    .map((source) =>
      source.label !== source.title &&
      (undated.has(source.id) || (sharing.get(source.label) ?? 0) > 1)
        ? { ...source, label: `${source.label}: ${source.title}` }
        : source,
    );

  const wanted = all.filter(
    (source) =>
      options.citedByCentre !== true || source.citedBy.some((item) => item.id === graph.centre),
  );
  const items = wanted.slice(0, MAX_SOURCES);
  const drawn = new Set(items);
  return {
    items,
    notDrawn: all.filter((source) => !drawn.has(source)),
    truncated: wanted.length > MAX_SOURCES,
  };
}

interface FirstMention {
  fromId: number;
  toId: number;
  fromKind: string;
  title: string;
  href: string;
  context: string | null;
}

/**
 * The first place each of these items is named: by a piece of writing, or by
 * another item in the drawing.
 */
async function firstMentions(
  db: Pool | PoolConnection,
  ids: readonly number[],
  viewer: Viewer,
): Promise<FirstMention[]> {
  const naming = visibilityFilter(viewer, 'ci');
  const named = visibilityFilter(viewer, 'target');
  const rows = await queryRows<
    RowDataPacket & {
      from_id: number;
      to_id: number;
      kind: string;
      slug: string;
      title: string;
      context: string | null;
      block_index: number | null;
    }
  >(
    db,
    `SELECT m.from_item_id AS from_id, m.to_item_id AS to_id, m.context, m.block_index,
            ci.kind, ci.slug, ci.title
       FROM mention m
       JOIN content_item ci ON ci.id = m.from_item_id
       JOIN content_item target ON target.id = m.to_item_id
      WHERE m.to_item_id IN (${placeholders(ids)}) AND m.occurrence = 0
        AND (ci.kind = 'essay' OR m.from_item_id IN (${placeholders(ids)}))
        AND ${naming.sql} AND ${named.sql}
      ORDER BY ci.title ASC, ci.id ASC`,
    [...ids, ...ids, ...naming.params, ...named.params],
  );
  return rows.map((row) => ({
    fromId: Number(row.from_id),
    toId: Number(row.to_id),
    fromKind: row.kind,
    title: row.title,
    href: backlinkHref(
      row.kind,
      row.slug,
      row.block_index === null ? null : Number(row.block_index),
    ),
    context: row.context,
  }));
}

/** The pieces of writing that cite each source, whether or not they are drawn. */
async function writingCiting(
  db: Pool | PoolConnection,
  sourceIds: readonly number[],
  viewer: Viewer,
): Promise<Map<number, (NodeUse & { id: number })[]>> {
  const uses = new Map<number, (NodeUse & { id: number })[]>();
  if (sourceIds.length === 0) return uses;
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<
    RowDataPacket & { source_id: number; id: number; slug: string; title: string }
  >(
    db,
    `SELECT DISTINCT c.source_item_id AS source_id, ci.id, ci.slug, ci.title
       FROM citation c
       JOIN content_item ci ON ci.id = c.citing_item_id
      WHERE c.source_item_id IN (${placeholders(sourceIds)})
        AND ci.kind = 'essay' AND ${visible.sql}
      ORDER BY ci.title ASC, ci.id ASC`,
    [...sourceIds, ...visible.params],
  );
  for (const row of rows) {
    const id = Number(row.source_id);
    uses.set(id, [
      ...(uses.get(id) ?? []),
      { id: Number(row.id), title: row.title, href: referenceHref('essay', row.slug) },
    ]);
  }
  return uses;
}

/** Everything the drawing and the panel beside it need. */
export async function describeGraph(
  db: Pool | PoolConnection,
  graph: Graph,
  viewer: Viewer,
  options: GraphSourceOptions = {},
): Promise<DescribedGraph> {
  const sources = await findGraphSources(db, graph, viewer, options);

  // A source can be in the walk already, through a link to its page.
  const walked = new Set(graph.nodes.map((node) => node.id));
  const all: GraphNode[] = [
    ...graph.nodes,
    ...sources.items
      .filter((source) => !walked.has(source.id))
      .map(({ id, title, href, distance }) => ({ id, kind: 'source', title, href, distance })),
  ];
  const ids = all.map((node) => node.id);

  // Only between items the walk already reached: a paragraph naming two of
  // them draws a line, and never adds a third item to the drawing. Kept to the
  // administrator, as the stored sentences are, until showing a visitor this
  // reading of the corpus is a decision somebody has made.
  const togetherIds = graph.nodes
    .filter((node) => node.kind !== 'essay' && node.kind !== 'source')
    .map((node) => node.id);

  const [mentions, citing, events, together] = await Promise.all([
    firstMentions(db, ids, viewer),
    writingCiting(
      db,
      all.filter((node) => node.kind === 'source').map((node) => node.id),
      viewer,
    ),
    listEventsByIds(
      db,
      all.filter((node) => node.kind === 'event').map((node) => node.id),
      viewer,
      200,
    ),
    isAdmin(viewer) ? namedTogetherAmong(db, togetherIds, viewer) : Promise.resolve([]),
  ]);

  const labels = new Map(sources.items.map((source) => [source.id, source.label]));
  const entries = new Map(events.map((event) => [event.id, event]));
  const mentionOf = new Map(mentions.map((item) => [`${item.fromId}:${item.toId}`, item]));

  const writing = new Map<number, Map<number, NodeUse>>();
  const addUse = (nodeId: number, essayId: number, use: NodeUse): void => {
    const uses = writing.get(nodeId) ?? new Map<number, NodeUse>();
    if (!uses.has(essayId)) uses.set(essayId, use);
    writing.set(nodeId, uses);
  };
  for (const { fromId, toId, fromKind, title, href } of mentions) {
    if (fromKind === 'essay') addUse(toId, fromId, { title, href });
  }
  for (const [sourceId, uses] of citing) {
    for (const { id, title, href } of uses) addUse(sourceId, id, { title, href });
  }

  return {
    ...graph,
    sourcesTruncated: sources.truncated,
    nodes: all.map((node) => ({
      ...node,
      label: labels.get(node.id) ?? node.title,
      hasGraph: isEntityKind(node.kind) || node.kind === 'essay',
      dateLabel: entries.get(node.id)?.dateLabel ?? null,
      place: entries.get(node.id)?.place?.title ?? null,
      otherSources: sources.notDrawn.flatMap(({ label, href, citedBy }) =>
        citedBy.filter((item) => item.id === node.id).map(({ pages }) => ({ label, href, pages })),
      ),
      writing: [...(writing.get(node.id)?.values() ?? [])],
    })),
    edges: [
      ...graph.edges.map((edge) => {
        const mention =
          edge.relation === 'mentioned'
            ? mentionOf.get(`${edge.source}:${edge.target}`)
            : undefined;
        return {
          ...edge,
          context: isAdmin(viewer) ? (mention?.context ?? null) : null,
          href: mention?.href ?? null,
          pages: [],
        };
      }),
      ...sources.items.flatMap((source) =>
        source.citedBy.map((item) => ({
          source: item.id,
          target: source.id,
          label: 'Cites',
          roleTitle: null,
          period: null,
          display: 'Cites',
          relation: 'cited' as const,
          context: null,
          href: null,
          pages: item.pages,
        })),
      ),
      ...together.map((pair) => ({
        source: pair.a,
        target: pair.b,
        label: 'Named together',
        roleTitle: null,
        period: null,
        display: `Named together in ${pair.paragraphs} paragraph${pair.paragraphs === 1 ? '' : 's'}`,
        relation: 'together' as const,
        context: null,
        href: null,
        pages: [],
        paragraphs: pair.paragraphs,
        texts: pair.texts,
      })),
    ],
  };
}
