/**
 * Repository for sources (the bibliography).
 *
 * A source is a `content_item` of kind 'source' plus a `source_detail` row.
 * The CSL-JSON in `source_detail.csl_json` is authoritative; the scalar
 * columns beside it (`container_title`, `issued_year`, `archive`, ...) are
 * derived copies maintained here on every write so that listing, sorting and
 * filtering do not have to open the JSON. They are never read back as truth.
 *
 * Every read takes a `Viewer` and applies `visibilityFilter`. See
 * `src/content/visibility.ts` for why that is centralised.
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
  type SqlParam,
} from '../db/pool.js';
import {
  buildCslItem,
  carryUneditedCsl,
  formatCslDate,
  issuedYear,
  parseCslDate,
  parseStoredCslItem,
  type CslItem,
  type SourceFormInput,
} from '../citations/csl.js';
import {
  citableCsl,
  governmentRecordFromInput,
  governmentRecordFromRow,
  governmentSelectColumns,
  saveGovernmentRecord,
  GOVERNMENT_SEARCH_COLUMNS,
  type GovernmentRecord,
  type GovernmentRecordInput,
} from './government-records.js';
import { changeItem, listReferencesBlockingDeletion, refreshItemsNaming } from './mentions.js';
import { matchEveryWord, parseCatalogueQuery } from './search.js';
import { slugify, uniqueSlug } from './slug.js';
import { visibilityFilter, type Viewer, type Visibility } from './visibility.js';

export interface SourceSummary {
  id: number;
  slug: string;
  title: string;
  titleOriginal: string | null;
  language: string | null;
  visibility: Visibility;
  noindex: boolean;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  cslType: string;
  containerTitle: string | null;
  issuedYear: number | null;
  archive: string | null;
}

export interface SourceRecord extends SourceSummary {
  summary: string | null;
  /** The stored CSL record, exactly as saved. The edit form reads this. */
  csl: CslItem;
  /**
   * What a citation renders from: `csl` with blank variables filled from the
   * government record. Equal to `csl` for every other source.
   */
  citableCsl: CslItem;
  /** Present only for a released government record. */
  government: GovernmentRecord | null;
  archiveLocation: string | null;
  callNumber: string | null;
  url: string | null;
  /** 'YYYY-MM-DD'; a DATE is a calendar day, not an instant. */
  accessedOn: string | null;
  notes: string | null;
  /**
   * The scan or PDF of the work itself, if one has been uploaded.
   *
   * Bytes are never served from here -- only through `/files/:id/:variant`,
   * which re-checks the owning item's visibility on every request.
   */
  fileObjectId: number | null;
  mimeType: string | null;
  byteSize: number | null;
  originalFilename: string | null;
}

interface SourceRow extends RowDataPacket {
  id: number;
  slug: string;
  title: string;
  title_original: string | null;
  language: string | null;
  summary: string | null;
  visibility: Visibility;
  noindex: number;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
  csl_type: string;
  csl_json: unknown;
  container_title: string | null;
  issued_year: number | null;
  archive: string | null;
  archive_location: string | null;
  call_number: string | null;
  url: string | null;
  accessed_on: string | null;
  notes: string | null;
  file_object_id: number | null;
  mime_type: string | null;
  byte_size: number | null;
  original_filename: string | null;
}

const SELECT_COLUMNS = `
  ci.id, ci.slug, ci.title, ci.title_original, ci.language, ci.summary,
  ci.visibility, ci.noindex, ci.published_at, ci.created_at, ci.updated_at,
  sd.csl_type, sd.csl_json, sd.container_title, sd.issued_year, sd.archive,
  sd.archive_location, sd.call_number, sd.url, sd.accessed_on, sd.notes,
  sd.file_object_id, fo.mime_type, fo.byte_size, fo.original_filename,
  ${governmentSelectColumns('gr')}
`;

const FROM_CLAUSE = `
  FROM content_item ci
  JOIN source_detail sd ON sd.content_item_id = ci.id
  LEFT JOIN file_object fo ON fo.id = sd.file_object_id
  LEFT JOIN source_government_record gr ON gr.content_item_id = ci.id
`;

function toRecord(row: SourceRow): SourceRecord {
  const csl = parseStoredCslItem(row.csl_json);
  const government = governmentRecordFromRow(row);
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    titleOriginal: row.title_original,
    language: row.language,
    summary: row.summary,
    visibility: row.visibility,
    noindex: row.noindex === 1,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cslType: row.csl_type,
    csl,
    citableCsl: citableCsl(csl, government),
    government,
    containerTitle: row.container_title,
    issuedYear: row.issued_year,
    archive: row.archive,
    archiveLocation: row.archive_location,
    callNumber: row.call_number,
    url: row.url,
    accessedOn: row.accessed_on,
    notes: row.notes,
    fileObjectId: row.file_object_id === null ? null : Number(row.file_object_id),
    mimeType: row.mime_type,
    byteSize: row.byte_size === null ? null : Number(row.byte_size),
    originalFilename: row.original_filename,
  };
}

const SEARCH_COLUMNS: readonly string[] = [
  'ci.title',
  'ci.title_original',
  'ci.summary',
  'sd.container_title',
  'sd.archive',
  'sd.call_number',
  ...GOVERNMENT_SEARCH_COLUMNS.map((column) => `gr.${column}`),
];

export interface ListSourcesOptions {
  search?: string | undefined;
  visibility?: Visibility | undefined;
  /**
   * Exact-match filters on the government record. Honoured only for an
   * administrator, like `visibility`: they are catalogue facets for finding
   * material again, not a public browsing feature.
   */
  agency?: string | undefined;
  classification?: string | undefined;
  collection?: string | undefined;
  limit?: number;
  offset?: number;
}

export interface ListSourcesResult {
  items: SourceRecord[];
  total: number;
}

export async function listSources(
  db: Pool | PoolConnection,
  viewer: Viewer,
  options: ListSourcesOptions = {},
): Promise<ListSourcesResult> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);

  const visible = visibilityFilter(viewer, 'ci');
  const conditions = [`ci.kind = 'source'`, visible.sql];
  const params: SqlParam[] = [...visible.params];

  // Every word somewhere, in any order, so "Deletant 1999" finds the book by
  // its author and its year together.
  const words = parseCatalogueQuery(options.search ?? '');
  if (words.length > 0) {
    const matches = matchEveryWord(SEARCH_COLUMNS, words, 'sd');
    conditions.push(matches.sql);
    params.push(...matches.params);
  }

  // Only an administrator may filter by visibility; for anonymous viewers the
  // filter is already fixed to 'public' and honouring the parameter would let
  // a crafted query probe for private rows.
  if (options.visibility !== undefined && viewer.kind === 'admin') {
    conditions.push('ci.visibility = ?');
    params.push(options.visibility);
  }

  if (viewer.kind === 'admin') {
    const facets: [string | undefined, string][] = [
      [options.agency, 'gr.originating_agency'],
      [options.classification, 'gr.original_classification'],
      [options.collection, 'gr.release_collection'],
    ];
    for (const [value, column] of facets) {
      const trimmed = value?.trim();
      if (trimmed === undefined || trimmed === '') continue;
      conditions.push(`${column} = ?`);
      params.push(trimmed);
    }
  }

  const where = `WHERE ${conditions.join(' AND ')}`;

  const totalRow = await queryOne<RowDataPacket & { total: number }>(
    db,
    `SELECT COUNT(*) AS total ${FROM_CLAUSE} ${where}`,
    params,
  );

  const rows = await queryRows<SourceRow>(
    db,
    `SELECT ${SELECT_COLUMNS} ${FROM_CLAUSE} ${where}
     ORDER BY ci.title ASC, ci.id ASC
     ${limitOffsetClause(limit, offset)}`,
    params,
  );

  return { items: rows.map(toRecord), total: totalRow?.total ?? 0 };
}

export async function findSourceBySlug(
  db: Pool | PoolConnection,
  slug: string,
  viewer: Viewer,
): Promise<SourceRecord | null> {
  const visible = visibilityFilter(viewer, 'ci');
  const row = await queryOne<SourceRow>(
    db,
    `SELECT ${SELECT_COLUMNS} ${FROM_CLAUSE}
      WHERE ci.kind = 'source' AND ci.slug = ? AND ${visible.sql}`,
    [slug, ...visible.params],
  );
  return row === null ? null : toRecord(row);
}

export async function findSourceById(
  db: Pool | PoolConnection,
  id: number,
  viewer: Viewer,
): Promise<SourceRecord | null> {
  const visible = visibilityFilter(viewer, 'ci');
  const row = await queryOne<SourceRow>(
    db,
    `SELECT ${SELECT_COLUMNS} ${FROM_CLAUSE}
      WHERE ci.kind = 'source' AND ci.id = ? AND ${visible.sql}`,
    [id, ...visible.params],
  );
  return row === null ? null : toRecord(row);
}

export interface GovernmentFacets {
  agencies: string[];
  classifications: string[];
  collections: string[];
}

/**
 * The distinct values the admin listing offers as filters.
 *
 * Read through `visibilityFilter` like everything else, although only the
 * admin listing calls it: a facet value is catalogue text, and a list of them
 * built for a visitor must not name what only private records hold.
 */
export async function listGovernmentFacets(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<GovernmentFacets> {
  const visible = visibilityFilter(viewer, 'ci');
  const distinct = async (column: string): Promise<string[]> => {
    const rows = await queryRows<RowDataPacket & { value: string }>(
      db,
      `SELECT DISTINCT gr.${column} AS value
         FROM source_government_record gr
         JOIN content_item ci ON ci.id = gr.content_item_id
        WHERE ci.kind = 'source' AND gr.${column} IS NOT NULL AND ${visible.sql}
        ORDER BY value ASC`,
      visible.params,
    );
    return rows.map((row) => row.value);
  };

  return {
    agencies: await distinct('originating_agency'),
    classifications: await distinct('original_classification'),
    collections: await distinct('release_collection'),
  };
}

/** Names already used in the catalogue, by the form field they belong to. */
export type SourceSuggestions = Record<
  | 'containerTitle'
  | 'collectionTitle'
  | 'publisher'
  | 'publisherPlace'
  | 'archive'
  /** Not one field: any box that asks for the name of an organization. */
  | 'organizations',
  string[]
>;

const SUGGESTED: Readonly<Record<Exclude<keyof SourceSuggestions, 'organizations'>, string>> = {
  containerTitle: '$."container-title"',
  collectionTitle: '$."collection-title"',
  publisher: '$.publisher',
  publisherPlace: '$."publisher-place"',
  archive: '$.archive',
};

const SUGGESTIONS_MAX = 500;

/**
 * What the source form offers to complete, so that one journal is spelled one
 * way throughout a bibliography.
 *
 * For the administrator, who is the only one with the form.
 */
export async function listSourceSuggestions(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<SourceSuggestions> {
  const suggestions: SourceSuggestions = {
    containerTitle: [],
    collectionTitle: [],
    publisher: [],
    publisherPlace: [],
    archive: [],
    organizations: [],
  };
  if (viewer.kind !== 'admin') return suggestions;

  const visible = visibilityFilter(viewer, 'ci');
  for (const [field, path] of Object.entries(SUGGESTED)) {
    const rows = await queryRows<RowDataPacket & { value: string }>(
      db,
      `SELECT DISTINCT JSON_UNQUOTE(JSON_EXTRACT(sd.csl_json, ?)) AS value
         FROM source_detail sd
         JOIN content_item ci ON ci.id = sd.content_item_id
        WHERE ci.kind = 'source' AND ${visible.sql}
          AND JSON_TYPE(JSON_EXTRACT(sd.csl_json, ?)) = 'STRING'
        ORDER BY value ASC
        ${limitOffsetClause(SUGGESTIONS_MAX, 0)}`,
      [path, ...visible.params, path],
    );
    suggestions[field as keyof SourceSuggestions] = rows.map((row) => row.value);
  }
  suggestions.organizations = await listOrganizationNames(db, viewer);
  return suggestions;
}

/**
 * Every organization the catalogue names: those with a page of their own,
 * those that wrote or edited a source, and the agencies of government records.
 *
 * A name in CSL is an organization's when it is stored whole, as `literal`.
 */
async function listOrganizationNames(db: Pool | PoolConnection, viewer: Viewer): Promise<string[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const limit = limitOffsetClause(SUGGESTIONS_MAX, 0);
  const read = async (sql: string): Promise<string[]> => {
    const rows = await queryRows<RowDataPacket & { value: string }>(db, sql, visible.params);
    return rows.map((row) => row.value.trim());
  };

  const names = [
    ...(await read(
      `SELECT ci.title AS value FROM content_item ci
        WHERE ci.kind = 'organization' AND ${visible.sql}
        ORDER BY value ASC ${limit}`,
    )),
    ...(await read(
      `SELECT DISTINCT named.value AS value
         FROM content_item ci
         JOIN source_detail sd ON sd.content_item_id = ci.id
         JOIN JSON_TABLE(
                JSON_ARRAY(
                  JSON_EXTRACT(sd.csl_json, '$.author'),
                  JSON_EXTRACT(sd.csl_json, '$.editor'),
                  JSON_EXTRACT(sd.csl_json, '$.translator')
                ),
                '$[*][*]' COLUMNS (value VARCHAR(500) PATH '$.literal')
              ) named
        WHERE ci.kind = 'source' AND named.value IS NOT NULL AND ${visible.sql}
        ORDER BY value ASC ${limit}`,
    )),
    ...(await read(
      `SELECT DISTINCT gr.originating_agency AS value
         FROM content_item ci
         JOIN source_government_record gr ON gr.content_item_id = ci.id
        WHERE ci.kind = 'source' AND gr.originating_agency IS NOT NULL AND ${visible.sql}
        ORDER BY value ASC ${limit}`,
    )),
  ];
  return [...new Set(names)].filter((name) => name !== '').sort((a, b) => a.localeCompare(b, 'ro'));
}

/**
 * The record a save would leave, for showing its footnote before saving.
 *
 * `stored` is the source being edited. What the form has no box for is carried
 * over from it exactly as `updateSource` does, or the preview would lose the
 * "de" of "de Gaulle" that the saved footnote keeps.
 */
export function previewCsl(input: SourceInput, stored: SourceRecord | null): CslItem {
  const built = buildCslItem({ ...input, id: stored?.slug ?? 'preview' });
  return citableCsl(
    stored === null ? built : carryUneditedCsl(built, stored.csl),
    input.government === undefined
      ? (stored?.government ?? null)
      : governmentRecordFromInput(input.government),
  );
}

// --- Writes ----------------------------------------------------------------

/** Form fields shared by create and update. */
export type SourceInput = Omit<SourceFormInput, 'id'> & {
  titleOriginal: string;
  summary: string;
  visibility: Visibility;
  noindex: boolean;
  /**
   * The released-government-record catalogue. Absent means "leave whatever is
   * stored alone", so callers that predate it -- and the tests that build
   * sources directly -- keep their behaviour. All fields blank removes it.
   */
  government?: GovernmentRecordInput | undefined;
};

async function slugExists(
  db: Pool | PoolConnection,
  slug: string,
  excludingId: number | null,
): Promise<boolean> {
  const row = await queryOne<RowDataPacket & { id: number }>(
    db,
    `SELECT id FROM content_item WHERE kind = 'source' AND slug = ? AND (? IS NULL OR id <> ?)`,
    [slug, excludingId, excludingId],
  );
  return row !== null;
}

function optionalText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** The day as the CSL record holds it, so that the two cannot disagree. */
function accessedDate(input: string): Date | null {
  const day = formatCslDate(parseCslDate(input));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Creates a source and returns its id.
 *
 * The whole write is one transaction: a `content_item` without its
 * `source_detail` row would be an item with no bibliographic record, which
 * every read path would then have to defend against.
 */
export async function createSource(pool: Pool, input: SourceInput): Promise<number> {
  return withTransaction(pool, (connection) => createSourceIn(connection, input));
}

/** The same, inside a transaction the caller already holds. */
export async function createSourceIn(
  connection: PoolConnection,
  input: SourceInput,
): Promise<number> {
  const slug = await uniqueSlug(
    slugify(input.title),
    (candidate) => slugExists(connection, candidate, null),
    'source',
  );

  const csl = buildCslItem({ ...input, id: slug });
  const publishedAt = input.visibility === 'public' ? new Date() : null;

  const itemResult = await execute(
    connection,
    `INSERT INTO content_item
       (kind, slug, title, title_original, language, summary, visibility, noindex, published_at)
     VALUES ('source', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      slug,
      input.title.trim(),
      optionalText(input.titleOriginal),
      optionalText(input.language),
      optionalText(input.summary),
      input.visibility,
      input.noindex ? 1 : 0,
      publishedAt,
    ],
  );

  const id = itemResult.insertId;

  await execute(
    connection,
    `INSERT INTO source_detail
       (content_item_id, csl_type, csl_json, container_title, issued_year,
        archive, archive_location, call_number, url, accessed_on, notes)
     VALUES (?, ?, CAST(? AS JSON), ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.cslType,
      JSON.stringify(csl),
      optionalText(input.containerTitle),
      issuedYear(csl),
      optionalText(input.archive),
      optionalText(input.archiveLocation),
      optionalText(input.callNumber),
      optionalText(input.url),
      accessedDate(input.accessed),
      optionalText(input.note),
    ],
  );

  if (input.government !== undefined) {
    await saveGovernmentRecord(connection, id, input.government);
  }

  return id;
}

/**
 * The record to store for a form save: what was typed, over what was there.
 *
 * Read under the transaction's `FOR UPDATE` on the content item, so the values
 * carried are the ones saved. A report `number` is one of them, and matters
 * twice: dropped, `citableCsl` would fill the gap with a cable or CREST number
 * from the government record -- a different identifier cited in its place.
 */
async function mergeWithStored(
  connection: PoolConnection,
  id: number,
  csl: CslItem,
): Promise<CslItem> {
  const row = await queryOne<RowDataPacket & { csl_json: unknown }>(
    connection,
    'SELECT csl_json FROM source_detail WHERE content_item_id = ?',
    [id],
  );
  return row === null ? csl : carryUneditedCsl(csl, parseStoredCslItem(row.csl_json));
}

/**
 * Updates a source.
 *
 * The slug is deliberately not regenerated when the title changes. Public
 * source pages are meant to be cited by URL, and a citation that stops
 * resolving because a typo was fixed in the title is worse than a slug that
 * no longer matches its title exactly.
 */
export async function updateSource(pool: Pool, id: number, input: SourceInput): Promise<boolean> {
  return changeItem(pool, id, async (connection) => {
    const existing = await queryOne<RowDataPacket & { slug: string; visibility: Visibility }>(
      connection,
      `SELECT slug, visibility FROM content_item WHERE id = ? AND kind = 'source' FOR UPDATE`,
      [id],
    );
    if (existing === null) return false;

    const csl = await mergeWithStored(
      connection,
      id,
      buildCslItem({ ...input, id: existing.slug }),
    );

    await execute(
      connection,
      `UPDATE content_item
          SET title = ?, title_original = ?, language = ?, summary = ?,
              visibility = ?, noindex = ?,
              published_at = CASE
                WHEN ? = 'public' AND published_at IS NULL THEN NOW(3)
                ELSE published_at
              END
        WHERE id = ?`,
      [
        input.title.trim(),
        optionalText(input.titleOriginal),
        optionalText(input.language),
        optionalText(input.summary),
        input.visibility,
        input.noindex ? 1 : 0,
        input.visibility,
        id,
      ],
    );

    await execute(
      connection,
      `UPDATE source_detail
          SET csl_type = ?, csl_json = CAST(? AS JSON), container_title = ?, issued_year = ?,
              archive = ?, archive_location = ?, call_number = ?, url = ?,
              accessed_on = ?, notes = ?
        WHERE content_item_id = ?`,
      [
        input.cslType,
        JSON.stringify(csl),
        optionalText(input.containerTitle),
        issuedYear(csl),
        optionalText(input.archive),
        optionalText(input.archiveLocation),
        optionalText(input.callNumber),
        optionalText(input.url),
        accessedDate(input.accessed),
        optionalText(input.note),
        id,
      ],
    );

    if (input.government !== undefined) {
      await saveGovernmentRecord(connection, id, input.government);
    }

    return true;
  });
}

/**
 * Publishes or unpublishes a source.
 *
 * `published_at` records the first time the item became public and is not
 * cleared on unpublish, so the audit trail keeps the original date.
 */
export async function setSourceVisibility(
  pool: Pool,
  id: number,
  visibility: Visibility,
): Promise<boolean> {
  const result = await execute(
    pool,
    `UPDATE content_item
        SET visibility = ?,
            published_at = CASE
              WHEN ? = 'public' AND published_at IS NULL THEN NOW(3)
              ELSE published_at
            END
      WHERE id = ? AND kind = 'source'`,
    [visibility, visibility, id],
  );
  if (result.affectedRows === 0) return false;
  await refreshItemsNaming(pool, id);
  return true;
}

/**
 * Deletes a source.
 *
 * Returns 'cited' instead of deleting when something still cites it: the
 * foreign key on `citation.source_item_id` is RESTRICT precisely so that
 * removing a source cannot silently break the apparatus of an essay. 'claimed'
 * is the same refusal for a source with a recorded position on a claim.
 */
export async function deleteSource(
  pool: Pool,
  id: number,
): Promise<'deleted' | 'not_found' | 'used' | 'claimed'> {
  return withTransaction(pool, async (connection) => {
    // A link to the source holds it as firmly as a footnote does.
    if ((await listReferencesBlockingDeletion(connection, id)).length > 0) return 'used';

    const claimed = await queryOne<RowDataPacket>(
      connection,
      'SELECT claim_id FROM claim_source WHERE source_item_id = ? LIMIT 1',
      [id],
    );
    if (claimed !== null) return 'claimed';

    const result = await execute(
      connection,
      `DELETE FROM content_item WHERE id = ? AND kind = 'source'`,
      [id],
    );
    return result.affectedRows > 0 ? 'deleted' : 'not_found';
  });
}

/**
 * Attaches an uploaded file to a source.
 *
 * The mirror of `attachFile` in `src/content/artifacts.ts`, deliberately: the
 * two columns are the same shape, so the two writes should read the same way.
 * Nothing here decides who may read the bytes -- `findServableFile` does that,
 * per request.
 */
export async function attachSourceFile(
  db: Pool | PoolConnection,
  sourceId: number,
  fileObjectId: number,
): Promise<boolean> {
  const result = await execute(
    db,
    'UPDATE source_detail SET file_object_id = ? WHERE content_item_id = ?',
    [fileObjectId, sourceId],
  );
  return result.affectedRows > 0;
}

/**
 * Removes the link between a source and its file.
 *
 * The `file_object` row and the bytes stay: they are content-addressed and may
 * still be owned by an artifact. Detaching is a statement about this record,
 * not about the file.
 */
export async function detachSourceFile(
  db: Pool | PoolConnection,
  sourceId: number,
): Promise<boolean> {
  const result = await execute(
    db,
    'UPDATE source_detail SET file_object_id = NULL WHERE content_item_id = ?',
    [sourceId],
  );
  return result.affectedRows > 0;
}
