/**
 * What belongs beside the section being written.
 *
 * Five lists, all worked out from the text in the editor rather than from the
 * saved essay, so they follow the writing:
 *
 *   cited     sources the section already cites, and with which pages
 *   claims    the claims it makes, with the sources on each side
 *   related   sources it does not cite, each with the reason it is here
 *   entities  the people, organizations, places and events it names
 *   unlinked  names it contains that match a record but are not linked
 *
 * A related source always says why. A suggestion without a reason has to be
 * opened to be judged, and a list of those is clutter.
 *
 * Administrator only: this reads unpublished text and private links. Every
 * read still goes through `visibilityFilter`, so there is no second rule here
 * about who may see what.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { parseStoredCslItem, sourceByline } from '../citations/csl.js';
import {
  CLAIM_POSITIONS,
  listClaims,
  taskFor,
  type Claim,
  type ClaimPosition,
  type ClaimSource,
} from './claims.js';
import { parseClaims } from './marks.js';
import { countPagesNaming } from './source-text.js';
import { resolveTargets } from './mentions.js';
import { parseReferences, targetKind } from './references.js';
import { visibilityFilter, type Viewer } from './visibility.js';

const ENTITY_KINDS = ['person', 'organization', 'place', 'event'] as const;

/** How many of each list the panel shows before "Show all". */
export const SHOWN = Object.freeze({ cited: 5, related: 3, entities: 5 });

/** Shorter names match too much ordinary prose to be worth offering. */
const MIN_NAME_LENGTH = 4;

export interface MaterialSource {
  id: number;
  slug: string;
  title: string;
  /** "Tismaneanu, 2003", or whichever half is known. */
  byline: string;
  /** Its text is here, to read and quote from. */
  hasText: boolean;
}

export interface CitedSource extends MaterialSource {
  pages: string[];
  /** Other pieces of writing that cite it. */
  otherPieces: number;
  inParagraph: boolean;
}

export interface RelatedSource extends MaterialSource {
  reasons: string[];
  kept: boolean;
}

export interface MaterialEntity {
  id: number;
  kind: string;
  slug: string;
  title: string;
  count: number;
  /** Other pieces of writing that name it. */
  otherPieces: number;
  inParagraph: boolean;
}

export interface UnlinkedName {
  /** The name exactly as the text spells it. */
  text: string;
  kind: string;
  slug: string;
  title: string;
  /** Where in the text it stands, since the same words may stand elsewhere too. */
  at: number;
}

export interface SectionClaim extends Claim {
  /** Its sources by position, leaving out a side nobody is on. */
  sides: { position: ClaimPosition; sources: ClaimSource[] }[];
}

export interface SectionMaterial {
  cited: CitedSource[];
  /** In the order the section makes them. */
  claims: SectionClaim[];
  related: RelatedSource[];
  hidden: MaterialSource[];
  entities: MaterialEntity[];
  unlinked: UnlinkedName[];
}

export interface MaterialRequest {
  essayId: number;
  markdown: string;
  /** The paragraph being written, so what it uses is listed first. */
  paragraph?: string;
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

/** "A", "A and B", "A, B and 3 more". */
function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

export async function loadSectionMaterial(
  db: Pool | PoolConnection,
  viewer: Viewer,
  request: MaterialRequest,
): Promise<SectionMaterial> {
  const { essayId, markdown } = request;
  const references = parseReferences(markdown);
  const targets = await resolveTargets(db, references);
  const nearby = new Set(
    parseReferences(request.paragraph ?? '').map(
      (reference) => `${targetKind(reference.kind)}:${reference.slug}`,
    ),
  );

  // First appearance decides the order, so the list reads like the section.
  const pagesBySource = new Map<number, string[]>();
  const countByEntity = new Map<number, number>();
  for (const reference of references) {
    const target = targets.get(`${targetKind(reference.kind)}:${reference.slug}`);
    if (target === undefined) continue;
    const id = Number(target.id);
    if (reference.kind === 'cite') {
      const pages = pagesBySource.get(id) ?? [];
      const page = reference.argument?.trim() ?? '';
      if (page !== '' && !pages.includes(page)) pages.push(page);
      pagesBySource.set(id, pages);
    } else if ((ENTITY_KINDS as readonly string[]).includes(target.kind)) {
      countByEntity.set(id, (countByEntity.get(id) ?? 0) + 1);
    }
  }

  const entityIds = [...countByEntity.keys()];
  const entities = await loadEntities(db, viewer, essayId, countByEntity, nearby);
  const entityTitles = new Map(entities.map((entity) => [entity.id, entity.title]));

  const codes = [...new Set(parseClaims(markdown).map((claim) => claim.code))];
  const names = await loadNames(db, viewer);
  const [cited, claims, suggestions, naming] = await Promise.all([
    loadCited(db, viewer, essayId, pagesBySource, nearby),
    listClaims(db, viewer, codes),
    loadSuggestions(db, viewer, essayId, entityIds, entityTitles),
    countPagesNaming(
      db,
      viewer,
      new Map(
        names
          .filter((record) => countByEntity.has(record.id))
          .map((record) => [
            record.id,
            [...new Set(record.names)].filter((name) => name.length >= MIN_NAME_LENGTH),
          ]),
      ),
    ),
  ]);
  addNaming(suggestions, naming, entityTitles);

  const uncited = [...suggestions.scores.keys()].filter((id) => !pagesBySource.has(id));
  const details = await loadSources(db, viewer, [...uncited, ...suggestions.hidden]);

  const related = uncited
    .filter((id) => !suggestions.hidden.has(id) && details.has(id))
    .map((id) => ({
      source: details.get(id)!,
      kept: suggestions.kept.has(id),
      reasons: suggestions.reasons.get(id) ?? [],
      score: suggestions.scores.get(id) ?? 0,
    }))
    .sort((a, b) => b.score - a.score || a.source.title.localeCompare(b.source.title))
    .map(({ source, kept, reasons }) => ({ ...source, kept, reasons }));

  return {
    cited,
    claims: claims
      .map((claim) => {
        // A footnote added a moment ago answers an objection before it is saved.
        const sources = claim.sources.map((source) => ({
          ...source,
          cited: source.cited || pagesBySource.has(source.id),
        }));
        const sides = CLAIM_POSITIONS.map((position) => ({
          position,
          sources: sources.filter((source) => source.position === position),
        })).filter((side) => side.sources.length > 0);
        return { ...claim, sources, sides, toDo: taskFor(sources, true) };
      })
      .sort((a, b) => codes.indexOf(a.code) - codes.indexOf(b.code)),
    related,
    hidden: [...suggestions.hidden]
      .filter((id) => !pagesBySource.has(id) && details.has(id))
      .map((id) => details.get(id)!)
      .sort((a, b) => a.title.localeCompare(b.title)),
    entities,
    unlinked: findUnlinkedNames(markdown, names, new Set(entityIds)),
  };
}

async function loadSources(
  db: Pool | PoolConnection,
  viewer: Viewer,
  ids: readonly number[],
): Promise<Map<number, MaterialSource>> {
  if (ids.length === 0) return new Map();
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<
    RowDataPacket & {
      id: number;
      slug: string;
      title: string;
      csl_json: unknown;
      issued_year: number | null;
      has_text: number;
    }
  >(
    db,
    `SELECT ci.id, ci.slug, ci.title, sd.csl_json, sd.issued_year,
            EXISTS (SELECT 1 FROM source_text_page p WHERE p.source_item_id = ci.id) AS has_text
       FROM content_item ci
       JOIN source_detail sd ON sd.content_item_id = ci.id
      WHERE ci.id IN (${placeholders(ids)}) AND ${visible.sql}`,
    [...ids, ...visible.params],
  );
  return new Map(
    rows.map((row) => [
      Number(row.id),
      {
        id: Number(row.id),
        slug: row.slug,
        title: row.title,
        byline: sourceByline(parseStoredCslItem(row.csl_json), row.issued_year),
        hasText: Number(row.has_text) === 1,
      },
    ]),
  );
}

async function loadCited(
  db: Pool | PoolConnection,
  viewer: Viewer,
  essayId: number,
  pagesBySource: ReadonlyMap<number, string[]>,
  nearby: ReadonlySet<string>,
): Promise<CitedSource[]> {
  const ids = [...pagesBySource.keys()];
  if (ids.length === 0) return [];

  const details = await loadSources(db, viewer, ids);
  const visible = visibilityFilter(viewer, 'ci');
  const counts = await queryRows<RowDataPacket & { id: number; pieces: number }>(
    db,
    `SELECT c.source_item_id AS id, COUNT(DISTINCT c.citing_item_id) AS pieces
       FROM citation c
       JOIN content_item ci ON ci.id = c.citing_item_id
      WHERE c.source_item_id IN (${placeholders(ids)})
        AND c.citing_item_id <> ? AND ci.kind = 'essay' AND ${visible.sql}
      GROUP BY c.source_item_id`,
    [...ids, essayId, ...visible.params],
  );
  const pieces = new Map(counts.map((row) => [Number(row.id), Number(row.pieces)]));

  const cited: CitedSource[] = [];
  for (const id of ids) {
    const source = details.get(id);
    if (source === undefined) continue;
    cited.push({
      ...source,
      pages: pagesBySource.get(id) ?? [],
      otherPieces: pieces.get(id) ?? 0,
      inParagraph: nearby.has(`source:${source.slug}`),
    });
  }
  return nearbyFirst(cited);
}

async function loadEntities(
  db: Pool | PoolConnection,
  viewer: Viewer,
  essayId: number,
  counts: ReadonlyMap<number, number>,
  nearby: ReadonlySet<string>,
): Promise<MaterialEntity[]> {
  const ids = [...counts.keys()];
  if (ids.length === 0) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const naming = visibilityFilter(viewer, 'piece');

  const rows = await queryRows<
    RowDataPacket & { id: number; kind: string; slug: string; title: string; pieces: number }
  >(
    db,
    `SELECT ci.id, ci.kind, ci.slug, ci.title, COUNT(DISTINCT piece.id) AS pieces
       FROM content_item ci
       LEFT JOIN mention m ON m.to_item_id = ci.id AND m.from_item_id <> ?
       LEFT JOIN content_item piece
         ON piece.id = m.from_item_id AND piece.kind = 'essay' AND ${naming.sql}
      WHERE ci.id IN (${placeholders(ids)}) AND ${visible.sql}
      GROUP BY ci.id, ci.kind, ci.slug, ci.title`,
    [essayId, ...naming.params, ...ids, ...visible.params],
  );

  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const entities: MaterialEntity[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row === undefined) continue;
    entities.push({
      id,
      kind: row.kind,
      slug: row.slug,
      title: row.title,
      count: counts.get(id) ?? 0,
      otherPieces: Number(row.pieces),
      inParagraph: nearby.has(`${row.kind}:${row.slug}`),
    });
  }
  return nearbyFirst(entities);
}

function nearbyFirst<T extends { inParagraph: boolean }>(items: readonly T[]): T[] {
  return [...items.filter((item) => item.inParagraph), ...items.filter((i) => !i.inParagraph)];
}

interface Suggestions {
  scores: Map<number, number>;
  reasons: Map<number, string[]>;
  kept: Set<number>;
  hidden: Set<number>;
}

/**
 * Why each source is suggested, and how strongly.
 *
 * Kept with the chapter outranks everything, because the operator said so. A
 * direct link to somebody the section names counts for more than having been
 * cited in the same piece as them, which is only a hint.
 */
async function loadSuggestions(
  db: Pool | PoolConnection,
  viewer: Viewer,
  essayId: number,
  entityIds: readonly number[],
  entityTitles: ReadonlyMap<number, string>,
): Promise<Suggestions> {
  const found: Suggestions = {
    scores: new Map(),
    reasons: new Map(),
    kept: new Set(),
    hidden: new Set(),
  };
  const add = (id: number, score: number, reason: string): void => {
    found.scores.set(id, (found.scores.get(id) ?? 0) + score);
    found.reasons.set(id, [...(found.reasons.get(id) ?? []), reason]);
  };

  const targetIds = [essayId, ...entityIds];
  const links = await queryRows<
    RowDataPacket & { source_id: number; target_id: number; relation: 'linked' | 'hidden' }
  >(
    db,
    `SELECT source_item_id AS source_id, target_item_id AS target_id, relation
       FROM source_link
      WHERE target_item_id IN (${placeholders(targetIds)})`,
    targetIds,
  );

  const linked = new Map<number, string[]>();
  for (const row of links) {
    const source = Number(row.source_id);
    const target = Number(row.target_id);
    if (target === essayId) {
      if (row.relation === 'hidden') found.hidden.add(source);
      else found.kept.add(source);
      continue;
    }
    const title = entityTitles.get(target);
    if (title !== undefined) linked.set(source, [...(linked.get(source) ?? []), title]);
  }
  for (const source of found.kept) add(source, 1000, 'Kept with this chapter');
  for (const [source, titles] of linked) {
    add(source, titles.length * 3, `Linked to ${nameList(titles.sort())}`);
  }

  if (entityIds.length === 0) return found;

  // Two ways a source is already tied to somebody named here: a piece that
  // names them cites it, or their own entry does.
  const visible = visibilityFilter(viewer, 'piece');
  const elsewhere = await queryRows<
    RowDataPacket & {
      source_id: number;
      entity_id: number;
      piece_id: number;
      piece_title: string;
    }
  >(
    db,
    `SELECT DISTINCT c.source_item_id AS source_id, m.to_item_id AS entity_id,
            piece.id AS piece_id, piece.title AS piece_title
       FROM mention m
       JOIN citation c ON c.citing_item_id = m.from_item_id
       JOIN content_item piece ON piece.id = m.from_item_id
      WHERE m.to_item_id IN (${placeholders(entityIds)})
        AND m.from_item_id <> ? AND ${visible.sql}
      UNION
     SELECT DISTINCT c.source_item_id, piece.id, piece.id, piece.title
       FROM citation c
       JOIN content_item piece ON piece.id = c.citing_item_id
      WHERE piece.id IN (${placeholders(entityIds)}) AND ${visible.sql}`,
    [...entityIds, essayId, ...visible.params, ...entityIds, ...visible.params],
  );

  const pieces = new Map<number, { titles: Map<number, string>; entities: Set<number> }>();
  for (const row of elsewhere) {
    const source = Number(row.source_id);
    const entry = pieces.get(source) ?? { titles: new Map(), entities: new Set() };
    entry.titles.set(Number(row.piece_id), row.piece_title);
    entry.entities.add(Number(row.entity_id));
    pieces.set(source, entry);
  }
  for (const [source, entry] of pieces) {
    const names = [...entry.entities]
      .map((id) => entityTitles.get(id))
      .filter((title): title is string => title !== undefined)
      .sort();
    if (names.length === 0) continue;
    const where = nameList([...entry.titles.values()].sort());
    const own = [...entry.titles.keys()].every((id) => entry.entities.has(id));
    add(
      source,
      names.length,
      own ? `Cited in the entry for ${where}` : `Cited in ${where}, with ${nameList(names)}`,
    );
  }
  return found;
}

/**
 * The weakest reason: a source's own text names somebody in the section.
 *
 * A central figure is in nearly every book, so this never outranks something
 * the operator did, and says how many pages so that a passing mention and a
 * chapter can be told apart.
 */
function addNaming(
  found: Suggestions,
  naming: readonly { sourceId: number; itemId: number; pages: number }[],
  entityTitles: ReadonlyMap<number, string>,
): void {
  const bySource = new Map<number, { title: string; pages: number }[]>();
  for (const { sourceId, itemId, pages } of naming) {
    const title = entityTitles.get(itemId);
    if (title === undefined) continue;
    bySource.set(sourceId, [...(bySource.get(sourceId) ?? []), { title, pages }]);
  }
  for (const [source, named] of bySource) {
    named.sort((a, b) => b.pages - a.pages || a.title.localeCompare(b.title));
    const described = named.map(
      ({ title, pages }) => `${title} (${pages} page${pages === 1 ? '' : 's'})`,
    );
    const share = named.reduce((sum, { pages }) => sum + pages / (pages + 10), 0) / named.length;
    found.scores.set(source, (found.scores.get(source) ?? 0) + share);
    found.reasons.set(source, [
      ...(found.reasons.get(source) ?? []),
      `Its text names ${nameList(described)}`,
    ]);
  }
}

// --- Names that are not linked yet -----------------------------------------

export interface NameRecord {
  id: number;
  kind: string;
  slug: string;
  title: string;
  names: string[];
}

function lines(value: string | null): string[] {
  return (value ?? '').split(/\r?\n/);
}

async function loadNames(db: Pool | PoolConnection, viewer: Viewer): Promise<NameRecord[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<
    RowDataPacket & {
      id: number;
      kind: string;
      slug: string;
      title: string;
      title_original: string | null;
      family_name: string | null;
      given_name: string | null;
      alternate_names: string | null;
      historical_names: string | null;
    }
  >(
    db,
    `SELECT ci.id, ci.kind, ci.slug, ci.title, ci.title_original,
            ad.family_name, ad.given_name, ad.alternate_names, pd.historical_names
       FROM content_item ci
       LEFT JOIN agent_detail ad ON ad.content_item_id = ci.id
       LEFT JOIN place_detail pd ON pd.content_item_id = ci.id
      WHERE ci.kind IN ('person', 'organization', 'place', 'event') AND ${visible.sql}`,
    visible.params,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    kind: row.kind,
    slug: row.slug,
    title: row.title,
    names: [
      row.title,
      row.title_original ?? '',
      row.given_name !== null && row.family_name !== null
        ? `${row.given_name} ${row.family_name}`
        : '',
      ...lines(row.alternate_names),
      ...lines(row.historical_names),
    ].map((name) => name.trim().normalize('NFC')),
  }));
}

/**
 * Drops accents one character at a time, so a position in the result is the
 * same position in the text. "Ceausescu" then finds "Ceaușescu".
 */
function fold(value: string): string {
  let folded = '';
  for (const unit of value.split('')) folded += unit.normalize('NFD')[0] ?? unit;
  return folded;
}

const isWordCharacter = (value: string | undefined): boolean =>
  value !== undefined && /[\p{L}\p{N}]/u.test(value);

/** References, code and timeline blocks are not prose to look for names in. */
const NOT_PROSE = /\[\[[^\]\n]*\]\]|```[\s\S]*?(?:```|$)|`[^`\n]*`|\]\([^)\n]*\)/g;

/**
 * Records whose name is in the text without a link, in order of appearance.
 *
 * Capitals must match: "Front" the organization is not "the front door". The
 * longest name wins where two overlap, so "Timisoara Uprising" is offered as
 * the event rather than as the city. The caller decides whether to link; this
 * only points.
 */
export function findUnlinkedNames(
  markdown: string,
  records: readonly NameRecord[],
  alreadyLinked: ReadonlySet<number>,
): UnlinkedName[] {
  let prose = fold(markdown.replace(NOT_PROSE, (match) => ' '.repeat(match.length)));

  // Grouped by name, because two people can share one and both are offered.
  const candidates = new Map<string, NameRecord[]>();
  for (const record of records) {
    for (const name of new Set(record.names.map(fold))) {
      if (name.length < MIN_NAME_LENGTH) continue;
      candidates.set(name, [...(candidates.get(name) ?? []), record]);
    }
  }

  const found = new Map<number, { at: number; name: UnlinkedName }>();
  for (const [needle, sharing] of [...candidates].sort((a, b) => b[0].length - a[0].length)) {
    let at = prose.indexOf(needle);
    while (at !== -1) {
      const end = at + needle.length;
      if (!isWordCharacter(prose[at - 1]) && !isWordCharacter(prose[end])) {
        for (const record of sharing) {
          const earlier = found.get(record.id);
          if (alreadyLinked.has(record.id) || (earlier !== undefined && earlier.at <= at)) continue;
          const { kind, slug, title } = record;
          found.set(record.id, {
            at,
            name: { text: markdown.slice(at, end), kind, slug, title, at },
          });
        }
        // Blanked so that a shorter name inside this one is not offered too.
        prose = prose.slice(0, at) + ' '.repeat(needle.length) + prose.slice(end);
      }
      at = prose.indexOf(needle, end);
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at).map((entry) => entry.name);
}
