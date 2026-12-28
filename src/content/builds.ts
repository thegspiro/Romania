/**
 * Compiling a manuscript into a single document.
 *
 * The division of labour is deliberate: **TypeScript assembles, Python
 * renders.** The web application walks the outline, applies the visibility
 * filter, demotes headings and rewrites references, then writes a plain
 * Markdown file and a CSL-JSON bibliography. The worker's only job is to run
 * Pandoc over those two files.
 *
 * That keeps the visibility decision in the one place CLAUDE.md requires it,
 * and avoids a second cross-language duplication of reference parsing.
 *
 * `audience` is the safety mechanism. A compiled file is a single object
 * containing many sections, so it is the one place a mistake would disclose
 * everything at once. The column records which viewer the document was
 * assembled for, and the download route refuses anything it does not match.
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
import type { Config } from '../config.js';
import { ANONYMOUS, adminViewer, visibilityFilter, type Viewer } from './visibility.js';
import { assembleDocument, type DocumentChoices, type ManuscriptRecord } from './manuscripts.js';
import { writtenDate, type Part } from './document-parts.js';
import { findCommitteeSettings, type PageFormat } from './committee-format.js';
import type { StorageBackend } from '../files/backend.js';

export const BUILD_FORMATS = ['pdf', 'docx', 'html', 'latex', 'markdown'] as const;
export type BuildFormat = (typeof BUILD_FORMATS)[number];

export function isBuildFormat(value: unknown): value is BuildFormat {
  return typeof value === 'string' && (BUILD_FORMATS as readonly string[]).includes(value);
}

/**
 * The version of a document. Single spaced for reading; double spaced with line
 * numbers, a wide margin and every mark shown, for working through by hand; or
 * as the university asks, for the committee.
 */
export const BUILD_LAYOUTS = ['reading', 'editing', 'committee'] as const;
export type BuildLayout = (typeof BUILD_LAYOUTS)[number];

export function isBuildLayout(value: unknown): value is BuildLayout {
  return typeof value === 'string' && (BUILD_LAYOUTS as readonly string[]).includes(value);
}

/** What was chosen for one file, kept so a list of files can say what each is. */
export interface BuildChoices {
  parts: Part[];
  /** Titles of the front- and back-matter pieces left out of it. */
  sectionsLeftOut: string[];
  /** Null for the whole document. */
  chapter: { slug: string; title: string } | null;
  numberSections: boolean;
  /** How the pages of a committee copy look. The worker reads it from here. */
  page?: PageFormat;
  /** The university's Word template, for a Word file that follows it. */
  wordTemplateFileId?: number;
}

/** A committee copy was asked for while the text still says a source is needed. */
export class SourceNeededError extends Error {
  constructor(readonly count: number) {
    super(`${count} places still need a source`);
    this.name = 'SourceNeededError';
  }
}

export type BuildAudience = 'admin' | 'public';

export function isBuildAudience(value: unknown): value is BuildAudience {
  return value === 'admin' || value === 'public';
}

export interface BuildRecord {
  id: number;
  manuscriptItemId: number;
  format: BuildFormat;
  layout: BuildLayout;
  audience: BuildAudience;
  /** Null for one compiled before there was anything to choose. */
  choices: BuildChoices | null;
  state: 'pending' | 'running' | 'succeeded' | 'failed';
  fileObjectId: number | null;
  sectionCount: number;
  wordCount: number;
  /** "Source needed" marks printed in it. Any at all and it cannot be published. */
  sourceNeededCount: number;
  log: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  /** When an administrator published this build for download; null otherwise. */
  publishedAt: Date | null;
  publishedBy: number | null;
  /** How many content items the document was assembled from. */
  itemCount: number;
}

function toRecord(row: RowDataPacket): BuildRecord {
  return {
    id: Number(row.id),
    manuscriptItemId: Number(row.manuscript_item_id),
    format: row.format as BuildFormat,
    layout: row.layout as BuildLayout,
    choices:
      row.choices === null
        ? null
        : ((typeof row.choices === 'string'
            ? JSON.parse(row.choices)
            : row.choices) as BuildChoices),
    audience: row.audience as BuildAudience,
    state: row.state as BuildRecord['state'],
    fileObjectId: row.file_object_id === null ? null : Number(row.file_object_id),
    sectionCount: Number(row.section_count ?? 0),
    wordCount: Number(row.word_count ?? 0),
    sourceNeededCount: Number(row.source_needed_count ?? 0),
    log: (row.log as string | null) ?? null,
    createdAt: row.created_at as Date,
    finishedAt: (row.finished_at as Date | null) ?? null,
    publishedAt: (row.published_at as Date | null) ?? null,
    publishedBy: row.published_by === null ? null : Number(row.published_by),
    itemCount: Number(row.item_count ?? 0),
  };
}

const BUILD_COLUMNS =
  'b.id, b.manuscript_item_id, b.format, b.layout, b.choices, b.audience, b.state, b.file_object_id, ' +
  'b.section_count, b.word_count, b.source_needed_count, b.log, b.created_at, b.finished_at, ' +
  'p.published_at, p.published_by, ' +
  // Counted rather than joined row by row: the download re-check needs the
  // number, and a build with none recorded is one compiled before this
  // application knew what went into it.
  '(SELECT COUNT(*) FROM manuscript_build_item i WHERE i.build_id = b.id) AS item_count';

/**
 * The build table with its publication, which at most one build per manuscript
 * has. Outer-joined so a build reads the same whether or not it is the one.
 */
const BUILD_FROM =
  'FROM manuscript_build b LEFT JOIN manuscript_published_build p ON p.build_id = b.id';

/** Staging directory for one build, relative to STORAGE_ROOT. */
export function stagingKey(buildId: number, filename: string): string {
  if (!Number.isSafeInteger(buildId) || buildId <= 0) {
    throw new TypeError(`Invalid build id: ${String(buildId)}`);
  }
  return `builds/${buildId}/${filename}`;
}

export interface RequestBuildResult {
  buildId: number;
  sectionCount: number;
  wordCount: number;
  withheldCitations: string[];
}

/**
 * Assembles a manuscript and queues it for rendering.
 *
 * The document is assembled for `audience` -- a public build uses an anonymous
 * viewer, so it can only contain sections that viewer could already read one
 * page at a time.
 *
 * Staging files are written before the job row is committed, so the worker
 * cannot observe a job whose input does not yet exist.
 */
export async function requestBuild(
  pool: Pool,
  config: Config,
  storage: StorageBackend,
  manuscript: ManuscriptRecord,
  options: {
    format: BuildFormat;
    audience: BuildAudience;
    requestedBy: number | null;
    layout?: BuildLayout;
  } & Pick<DocumentChoices, 'parts' | 'sectionsOff' | 'chapterId'>,
): Promise<RequestBuildResult> {
  const layout = options.layout ?? 'reading';
  // It prints the marks the author left for themselves.
  if (layout === 'editing' && (options.format !== 'pdf' || options.audience !== 'admin')) {
    throw new TypeError('An editing copy is a PDF for its author only.');
  }
  // It holds everything, private pieces included, and is the author's to send.
  if (
    layout === 'committee' &&
    ((options.format !== 'pdf' && options.format !== 'docx') || options.audience !== 'admin')
  ) {
    throw new TypeError('A committee copy is a PDF or a Word file, made for its author.');
  }

  const viewer: Viewer =
    options.audience === 'public' ? ANONYMOUS : adminViewer(options.requestedBy ?? 0);

  const document = await assembleDocument(pool, manuscript, viewer, {
    ...options,
    showMarks: layout === 'editing',
  });
  if (layout === 'committee' && document.sourceNeededCount > 0) {
    throw new SourceNeededError(document.sourceNeededCount);
  }

  const settings = await findCommitteeSettings(pool, manuscript.id);
  const { lineSpacing, margins, pageNumbers } = settings.format;
  const choices: BuildChoices = {
    parts: document.parts,
    sectionsLeftOut: document.sectionsLeftOut,
    chapter: document.chapter,
    numberSections: manuscript.numberSections,
    ...(layout === 'committee' ? { page: { lineSpacing, margins, pageNumbers } } : {}),
    // Not for a public file: the template's own header and footer are words
    // that nothing has checked against what a visitor may read.
    ...(options.format === 'docx' && options.audience === 'admin' && settings.template !== null
      ? { wordTemplateFileId: settings.template.fileId }
      : {}),
  };

  return withTransaction(pool, async (connection) => {
    const inserted = await execute(
      connection,
      `INSERT INTO manuscript_build
         (manuscript_item_id, format, layout, audience, state, section_count, word_count,
          source_needed_count, choices, requested_by)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, CAST(? AS JSON), ?)`,
      [
        manuscript.id,
        options.format,
        layout,
        options.audience,
        document.sectionCount,
        document.wordCount,
        document.sourceNeededCount,
        JSON.stringify(choices),
        options.requestedBy,
      ],
    );
    const buildId = inserted.insertId;

    // What the document was assembled from, recorded in the same transaction
    // as the build row. A published download re-checks every one of these on
    // every request; a build with none recorded can never satisfy that check,
    // which is what keeps a document compiled before the withholding fix out
    // of public reach without a version flag to remember.
    if (document.itemIds.length > 0) {
      const placeholders = document.itemIds.map(() => '(?, ?)').join(', ');
      await execute(
        connection,
        `INSERT INTO manuscript_build_item (build_id, content_item_id) VALUES ${placeholders}`,
        document.itemIds.flatMap((itemId) => [buildId, itemId]),
      );
    }

    // Staged through the storage backend like everything else, so the worker
    // reads the same two keys whether they are files on a shared volume or
    // objects in a bucket. Pandoc never learns which.
    //
    const frontMatter = buildMetadataBlock(manuscript, layout, choices);
    await storage.put(
      stagingKey(buildId, 'document.md'),
      Buffer.from(`${frontMatter}\n\n${document.markdown}\n`, 'utf8'),
    );

    await storage.put(
      stagingKey(buildId, 'references.json'),
      Buffer.from(JSON.stringify(document.bibliography, null, 2), 'utf8'),
    );

    // Which stored file stands behind each image address. The decision about
    // each was made during assembly; the worker embeds what is listed here and
    // prints the description of anything that is not.
    //
    // None for a public build. Its download is re-checked item by item, and
    // nothing records which files it holds: an image detached from its item,
    // or withdrawn, would stay readable inside the document.
    const images = options.audience === 'admin' ? document.images : [];
    await storage.put(
      stagingKey(buildId, 'images.json'),
      Buffer.from(JSON.stringify(images, null, 2), 'utf8'),
    );

    await execute(
      connection,
      `INSERT INTO job (kind, payload) VALUES ('manuscript.compile', CAST(? AS JSON))`,
      [JSON.stringify({ buildId })],
    );

    return {
      buildId,
      sectionCount: document.sectionCount,
      wordCount: document.wordCount,
      withheldCitations: document.withheldCitations,
    };
  });
}

/**
 * Pandoc's YAML metadata block.
 *
 * Values are JSON-encoded, which is valid YAML for scalars and removes any
 * question of a colon or quote in a title terminating the block early.
 */
function buildMetadataBlock(
  manuscript: ManuscriptRecord,
  layout: BuildLayout,
  choices: BuildChoices,
): string {
  const title = choices.chapter?.title ?? manuscript.title;
  const fields: [string, string | boolean | null][] = [
    // The file's own properties. `title` itself would have Pandoc print a title
    // block, and the title page is a part like any other: it can be off.
    ['pagetitle', title],
    ['title-meta', title],
    ['author-meta', manuscript.authorName],
    [
      'running-head',
      layout === 'editing'
        ? `Draft, ${writtenDate(new Date().toISOString().slice(0, 10))}`
        : shortened(title, 80),
    ],
    ['numbersections', manuscript.numberSections],
    ['suppress-bibliography', !choices.parts.includes('bibliography')],
    ['link-citations', true],
    ['lang', 'en'],
  ];

  const lines = fields
    .filter(([, value]) => value !== null && value !== '')
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`);

  return ['---', ...lines, '---'].join('\n');
}

/** Cut at a word, for the one line at the top of a page. */
function shortened(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 1))}…`;
}

export async function listBuilds(
  db: Pool | PoolConnection,
  manuscriptId: number,
  limit = 20,
): Promise<BuildRecord[]> {
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ${BUILD_COLUMNS} ${BUILD_FROM}
      WHERE b.manuscript_item_id = ?
      ORDER BY b.created_at DESC, b.id DESC
      ${limitOffsetClause(Math.min(Math.max(Math.trunc(limit), 1), 100))}`,
    [manuscriptId],
  );
  return rows.map(toRecord);
}

export async function findBuild(
  db: Pool | PoolConnection,
  buildId: number,
): Promise<BuildRecord | null> {
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT ${BUILD_COLUMNS} ${BUILD_FROM} WHERE b.id = ?`,
    [buildId],
  );
  return row === null ? null : toRecord(row);
}

/** File extension and content type for each output format. */
export const BUILD_MEDIA: Readonly<Record<BuildFormat, { extension: string; mimeType: string }>> =
  Object.freeze({
    pdf: { extension: 'pdf', mimeType: 'application/pdf' },
    docx: {
      extension: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    },
    html: { extension: 'html', mimeType: 'text/html' },
    latex: { extension: 'tex', mimeType: 'application/x-tex' },
    markdown: { extension: 'md', mimeType: 'text/markdown' },
  });

const LAYOUT_LABELS: Readonly<Record<BuildLayout, string>> = Object.freeze({
  reading: 'reading copy',
  editing: 'editing copy',
  committee: 'committee copy',
});

const FORMAT_LABELS: Readonly<Record<BuildFormat, string>> = Object.freeze({
  pdf: 'PDF',
  docx: 'Word file',
  html: 'Web page',
  latex: 'LaTeX',
  markdown: 'Markdown',
});

/** "PDF, editing copy": what a compiled file is, for people. */
export function buildLabel(build: Pick<BuildRecord, 'format' | 'layout'>): string {
  const label = FORMAT_LABELS[build.format];
  return build.format === 'pdf' || build.layout === 'committee'
    ? `${label}, ${LAYOUT_LABELS[build.layout]}`
    : label;
}

/**
 * The name a compiled file is saved under: what it is of, which version, and
 * the day. It is what stops an editing copy being sent to a committee.
 */
export function buildFilename(manuscript: ManuscriptRecord, build: BuildRecord): string {
  const slug = build.choices?.chapter?.slug ?? manuscript.slug;
  const short = slug.length <= 60 ? slug : slug.slice(0, 60).replace(/-[^-]*$/, '');
  const version =
    build.format === 'pdf' || build.layout === 'committee'
      ? LAYOUT_LABELS[build.layout].replace(' ', '-')
      : build.format;
  const day = build.createdAt.toISOString().slice(0, 10);
  const audience = build.audience === 'public' ? '-public' : '';
  return `${short}-${version}${audience}-${day}.${BUILD_MEDIA[build.format].extension}`;
}

// --- Publishing ------------------------------------------------------------

/**
 * Why a build may not be published.
 *
 * Returned rather than thrown so the editor can say which rule stopped it;
 * every one of these is a state the operator can see and fix.
 */
export type PublishRefusal =
  | 'not_succeeded'
  | 'no_output'
  | 'not_public_audience'
  | 'manuscript_not_public'
  | 'no_recorded_items'
  | 'source_needed'
  | 'one_chapter'
  | 'contains_unpublished';

export type PublishOutcome = { ok: true } | { ok: false; reason: PublishRefusal };

/**
 * Publishes one build as the manuscript's public download.
 *
 * Six conditions, checked in one transaction holding the build row, because
 * a compiled file is the one object where a mistake discloses every section at
 * once:
 *
 *   1. it rendered successfully and its bytes are still on record;
 *   2. it was assembled for `public`, meaning with `ANONYMOUS` -- an admin
 *      build contains what an administrator could see and is never publishable
 *      whatever else is true of it;
 *   3. the manuscript itself is published, because a download nobody can find
 *      a page for is still a download;
 *   4. the build records what it was assembled from. A build with no recorded
 *      items predates this application knowing, which in practice means it
 *      predates the fix that withholds private titles from a compiled
 *      document. Recompiling is the way forward, and recompiling is also what
 *      rewrites those references;
 *   5. it prints no "[source needed]". The count was taken when it was
 *      assembled, so finishing the text afterwards does not clear a file that
 *      still says otherwise;
 *   6. every recorded item is still published *now*. The document was written
 *      once, so this is the only moment the question can honestly be asked
 *      before the bytes are handed over.
 *
 * Condition 5 is re-checked on every download as well. It is checked here too
 * so publishing a build that is already stale fails loudly at the click rather
 * than silently at the first request.
 */
export async function publishBuild(
  pool: Pool,
  buildId: number,
  publishedBy: number | null,
): Promise<PublishOutcome> {
  return withTransaction(pool, async (connection) => {
    const build = await findBuild(connection, buildId);
    if (build === null) return { ok: false, reason: 'not_succeeded' };
    if (build.state !== 'succeeded') return { ok: false, reason: 'not_succeeded' };
    if (build.fileObjectId === null) return { ok: false, reason: 'no_output' };
    if (build.audience !== 'public') return { ok: false, reason: 'not_public_audience' };
    if (build.itemCount === 0) return { ok: false, reason: 'no_recorded_items' };
    if (build.sourceNeededCount > 0) return { ok: false, reason: 'source_needed' };
    // The address is the manuscript's, and says nothing about a single chapter.
    if ((build.choices?.chapter ?? null) !== null) return { ok: false, reason: 'one_chapter' };

    // FOR UPDATE on the manuscript, not because this read needs it but because
    // the write below does: at most one build per manuscript may be published,
    // and two administrators clicking at once would otherwise collide on the
    // primary key rather than queue behind each other. It is the same lock
    // `updateEssay` takes before allocating a revision number.
    const manuscriptVisible = await queryOne<RowDataPacket & { id: number }>(
      connection,
      `SELECT ci.id FROM content_item ci
        WHERE ci.id = ? AND ci.kind = 'manuscript' AND ${visibilityFilter(ANONYMOUS, 'ci').sql}
        FOR UPDATE`,
      [build.manuscriptItemId],
    );
    if (manuscriptVisible === null) return { ok: false, reason: 'manuscript_not_public' };

    const withheld = await countWithheldItems(connection, buildId);
    if (withheld > 0) return { ok: false, reason: 'contains_unpublished' };

    // At most one published build per manuscript, which the table's primary
    // key already guarantees. Withdrawing the previous one is written out
    // rather than left to an upsert, because replacing the download is what
    // publishing a newer build means and the statement should say so.
    await execute(
      connection,
      'DELETE FROM manuscript_published_build WHERE manuscript_item_id = ?',
      [build.manuscriptItemId],
    );
    await execute(
      connection,
      `INSERT INTO manuscript_published_build (manuscript_item_id, build_id, published_by)
       VALUES (?, ?, ?)`,
      [build.manuscriptItemId, buildId, publishedBy],
    );

    return { ok: true };
  });
}

/** Withdraws a published download. Takes effect on the next request. */
export async function withdrawBuild(pool: Pool, buildId: number): Promise<boolean> {
  const result = await execute(pool, 'DELETE FROM manuscript_published_build WHERE build_id = ?', [
    buildId,
  ]);
  return result.affectedRows > 0;
}

/**
 * How many of a build's recorded items are no longer readable by a visitor.
 *
 * Counts what is *missing* rather than what is present, so a deleted item
 * counts as withheld too: the row in `manuscript_build_item` has no foreign
 * key precisely so a deletion leaves the record standing and fails this check
 * rather than quietly shrinking the set that has to pass it.
 */
async function countWithheldItems(db: Pool | PoolConnection, buildId: number): Promise<number> {
  const visible = visibilityFilter(ANONYMOUS, 'ci');
  const row = await queryOne<RowDataPacket & { withheld: number }>(
    db,
    `SELECT COUNT(*) AS withheld
       FROM manuscript_build_item i
       LEFT JOIN content_item ci
         ON ci.id = i.content_item_id AND ${visible.sql}
      WHERE i.build_id = ? AND ci.id IS NULL`,
    [...visible.params, buildId],
  );
  return Number(row?.withheld ?? 0);
}

/**
 * The build to serve for a public download of this manuscript, or null.
 *
 * This is invariant 3 for a file that was written once. Everything it asks is
 * asked now, at request time: the manuscript is still published, a build is
 * still published, its bytes are still on record, and every section and cited
 * source that went into it is still readable by a visitor. Any one of them failing means null,
 * and the route turns null into a 404 -- never a 403, because the existence of
 * an unpublished manuscript is itself the disclosure.
 */
export async function findPublicDownload(
  db: Pool | PoolConnection,
  manuscriptSlug: string,
): Promise<BuildRecord | null> {
  const visible = visibilityFilter(ANONYMOUS, 'ci');
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT ${BUILD_COLUMNS}
       FROM manuscript_build b
       JOIN manuscript_published_build p ON p.build_id = b.id
       JOIN content_item ci ON ci.id = b.manuscript_item_id
      WHERE ci.kind = 'manuscript'
        AND ci.slug = ?
        AND ${visible.sql}
        AND b.audience = 'public'
        AND b.state = 'succeeded'
        AND b.file_object_id IS NOT NULL`,
    [manuscriptSlug, ...visible.params],
  );
  if (row === null) return null;

  const build = toRecord(row);
  // Belt and braces, and not redundant: the query above proves the manuscript
  // and the build are published, this proves every item whose record is
  // printed inside the file still is -- sections, cited sources, mentioned
  // subjects, timeline events. One unpublished after the document was compiled is exactly the case the bytes cannot know about.
  if (build.itemCount === 0) return null;
  if ((await countWithheldItems(db, build.id)) > 0) return null;

  return build;
}
