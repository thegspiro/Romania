/**
 * Manuscripts: the structure that knows how the pieces fit together.
 *
 * Each essay is a page in its own right. A manuscript records where those
 * pieces sit in a single document, so the same prose serves both without being
 * written twice.
 *
 * The outline is an ordered list with a depth column rather than a
 * parent/child tree -- see the comment on `manuscript_section` in migration
 * 0005 for why. Everything here is therefore a linear walk.
 *
 * `assembleDocument` is where the visibility rule and compilation meet: it
 * takes a `Viewer` like every other read path, so the document produced for
 * the public can only ever contain what the public may already read.
 */
import type { RowDataPacket } from 'mysql2/promise';
import {
  execute,
  queryOne,
  queryRows,
  withTransaction,
  type Pool,
  type PoolConnection,
} from '../db/pool.js';
import { slugify, uniqueSlug } from './slug.js';
import { canView, visibilityFilter, type Viewer, type Visibility } from './visibility.js';
import { parseStoredCslItem, type CslItem } from '../citations/csl.js';
import {
  citableCsl,
  governmentRecordFromRow,
  governmentSelectColumns,
} from './government-records.js';
import {
  isBlankNote,
  locateNotes,
  parseReferences,
  referenceHref,
  targetKind,
} from './references.js';
import { countSourceNeeded, withPrintedMarks, withoutPrivateMarks } from './marks.js';
import {
  PART_LABELS,
  PARTS,
  committeePage,
  copyrightPage,
  listParts,
  partMarker,
  savePartTexts,
  titlePage,
  type Part,
  type StoredPart,
} from './document-parts.js';
import { resolveTargets } from './mentions.js';
import {
  countWords,
  imageSources,
  locateTimelineBlocks,
  parseTimelineDirectives,
  WITHHELD_LABEL,
} from './markdown.js';
import { resolveTimelineDirectives, timelineDirectiveKey, type TimelineEntry } from './timeline.js';
import { findServableFile } from '../files/repository.js';

export const SECTION_ROLES = ['front_matter', 'body', 'appendix', 'back_matter'] as const;
export type SectionRole = (typeof SECTION_ROLES)[number];

export function isSectionRole(value: unknown): value is SectionRole {
  return typeof value === 'string' && (SECTION_ROLES as readonly string[]).includes(value);
}

export const MAX_SECTION_DEPTH = 5;

export interface ManuscriptRecord {
  id: number;
  slug: string;
  title: string;
  subtitle: string | null;
  summary: string | null;
  visibility: Visibility;
  noindex: boolean;
  authorName: string | null;
  degree: string | null;
  institution: string | null;
  submittedOn: string | null;
  abstractMarkdown: string | null;
  acknowledgementsMarkdown: string | null;
  numberSections: boolean;
  createdAt: Date;
  updatedAt: Date;
  href: string;
}

export interface WordTarget {
  low: number;
  high: number;
}

export interface SectionRecord {
  id: number;
  itemId: number;
  kind: string;
  slug: string;
  /** The title as it reads in this manuscript, honouring an override. */
  title: string;
  ownTitle: string;
  position: number;
  depth: number;
  role: SectionRole;
  visibility: Visibility;
  wordCount: number;
  /** What it is meant to be, or null when nobody has said. */
  wordTarget: WordTarget | null;
  /** Whether a compiled document has it. Asked only of front and back matter. */
  isOn: boolean;
  href: string;
}

const MANUSCRIPT_COLUMNS = `
  ci.id, ci.slug, ci.title, ci.summary, ci.visibility, ci.noindex,
  ci.created_at, ci.updated_at,
  md.subtitle, md.author_name, md.degree, md.institution, md.submitted_on,
  md.abstract_markdown, md.acknowledgements_markdown, md.number_sections
`;

const MANUSCRIPT_FROM = `
  FROM content_item ci
  JOIN manuscript_detail md ON md.content_item_id = ci.id
`;

function toManuscript(row: RowDataPacket): ManuscriptRecord {
  return {
    id: Number(row.id),
    slug: String(row.slug),
    title: String(row.title),
    subtitle: (row.subtitle as string | null) ?? null,
    summary: (row.summary as string | null) ?? null,
    visibility: row.visibility as Visibility,
    noindex: row.noindex === 1,
    authorName: (row.author_name as string | null) ?? null,
    degree: (row.degree as string | null) ?? null,
    institution: (row.institution as string | null) ?? null,
    submittedOn: row.submitted_on === null ? null : String(row.submitted_on).slice(0, 10),
    abstractMarkdown: (row.abstract_markdown as string | null) ?? null,
    acknowledgementsMarkdown: (row.acknowledgements_markdown as string | null) ?? null,
    numberSections: row.number_sections === 1,
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
    href: referenceHref('manuscript', String(row.slug)),
  };
}

function text(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

// --- Reads -----------------------------------------------------------------

export async function findManuscriptBySlug(
  db: Pool | PoolConnection,
  slug: string,
  viewer: Viewer,
): Promise<ManuscriptRecord | null> {
  const visible = visibilityFilter(viewer, 'ci');
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT ${MANUSCRIPT_COLUMNS} ${MANUSCRIPT_FROM}
      WHERE ci.kind = 'manuscript' AND ci.slug = ? AND ${visible.sql}`,
    [slug, ...visible.params],
  );
  return row === null ? null : toManuscript(row);
}

export async function findManuscriptById(
  db: Pool | PoolConnection,
  id: number,
  viewer: Viewer,
): Promise<ManuscriptRecord | null> {
  const visible = visibilityFilter(viewer, 'ci');
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT ${MANUSCRIPT_COLUMNS} ${MANUSCRIPT_FROM}
      WHERE ci.kind = 'manuscript' AND ci.id = ? AND ${visible.sql}`,
    [id, ...visible.params],
  );
  return row === null ? null : toManuscript(row);
}

export async function listManuscripts(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<ManuscriptRecord[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ${MANUSCRIPT_COLUMNS} ${MANUSCRIPT_FROM}
      WHERE ci.kind = 'manuscript' AND ${visible.sql}
      ORDER BY ci.title ASC`,
    visible.params,
  );
  return rows.map(toManuscript);
}

/**
 * The outline, in reading order, filtered to what the viewer may see.
 *
 * A private section is omitted entirely -- no placeholder, no gap in the
 * numbering. A "section 4 withheld" marker would disclose that it exists,
 * which is precisely what invariant 2 forbids.
 */
export async function listSections(
  db: Pool | PoolConnection,
  manuscriptId: number,
  viewer: Viewer,
): Promise<SectionRecord[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ms.id, ms.content_item_id, ms.position, ms.depth, ms.role, ms.title_override,
            ms.word_target_low, ms.word_target_high, ms.is_on,
            ci.kind, ci.slug, ci.title, ci.visibility,
            COALESCE(ed.word_count, 0) AS word_count
       FROM manuscript_section ms
       JOIN content_item ci ON ci.id = ms.content_item_id
       LEFT JOIN essay_detail ed ON ed.content_item_id = ci.id
      WHERE ms.manuscript_item_id = ? AND ${visible.sql}
      ORDER BY ms.position ASC, ms.id ASC`,
    [manuscriptId, ...visible.params],
  );

  return rows.map((row) => ({
    id: Number(row.id),
    itemId: Number(row.content_item_id),
    kind: String(row.kind),
    slug: String(row.slug),
    title: String(row.title_override ?? row.title),
    ownTitle: String(row.title),
    position: Number(row.position),
    depth: Number(row.depth),
    role: row.role as SectionRole,
    visibility: row.visibility as Visibility,
    wordCount: Number(row.word_count ?? 0),
    wordTarget:
      row.word_target_high === null
        ? null
        : {
            low: Number(row.word_target_low ?? row.word_target_high),
            high: Number(row.word_target_high),
          },
    isOn: row.is_on === 1,
    href: referenceHref(String(row.kind), String(row.slug)),
  }));
}

/** Manuscripts an item appears in, so a page can show where it belongs. */
export async function listPlacementsOf(
  db: Pool | PoolConnection,
  itemId: number,
  viewer: Viewer,
): Promise<{ manuscript: ManuscriptRecord; sectionId: number; position: number }[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ${MANUSCRIPT_COLUMNS}, ms.id AS section_id, ms.position
       FROM manuscript_section ms
       JOIN content_item ci ON ci.id = ms.manuscript_item_id
       JOIN manuscript_detail md ON md.content_item_id = ci.id
      WHERE ms.content_item_id = ? AND ${visible.sql}
      ORDER BY ci.title ASC`,
    [itemId, ...visible.params],
  );

  return rows.map((row) => ({
    manuscript: toManuscript(row),
    sectionId: Number(row.section_id),
    position: Number(row.position),
  }));
}

export interface SectionNavigation {
  manuscript: ManuscriptRecord;
  index: number;
  total: number;
  previous: SectionRecord | null;
  next: SectionRecord | null;
  current: SectionRecord;
}

/**
 * Where a piece sits in the whole: "Chapter 3 of 8", with prev and next.
 *
 * Computed over the viewer-filtered outline, so a reader never learns that
 * something was skipped between two sections they can see.
 */
export async function navigationFor(
  db: Pool | PoolConnection,
  manuscriptId: number,
  itemId: number,
  viewer: Viewer,
): Promise<SectionNavigation | null> {
  const manuscript = await findManuscriptById(db, manuscriptId, viewer);
  if (manuscript === null) return null;

  const sections = await listSections(db, manuscriptId, viewer);
  const index = sections.findIndex((section) => section.itemId === itemId);
  if (index === -1) return null;

  return {
    manuscript,
    index,
    total: sections.length,
    previous: sections[index - 1] ?? null,
    next: sections[index + 1] ?? null,
    current: sections[index]!,
  };
}

// --- Writes ----------------------------------------------------------------

export interface ManuscriptInput {
  title: string;
  subtitle: string;
  summary: string;
  visibility: Visibility;
  noindex: boolean;
  authorName: string;
  degree: string;
  institution: string;
  submittedOn: string;
  abstractMarkdown: string;
  acknowledgementsMarkdown: string;
  numberSections: boolean;
  /** Text of the parts written in the settings. One left out is not changed. */
  partTexts?: Readonly<Partial<Record<StoredPart, string>>>;
}

function detailParams(input: ManuscriptInput): (string | number | null)[] {
  return [
    text(input.subtitle),
    text(input.authorName),
    text(input.degree),
    text(input.institution),
    /^\d{4}-\d{2}-\d{2}$/.test(input.submittedOn.trim()) ? input.submittedOn.trim() : null,
    text(input.abstractMarkdown),
    text(input.acknowledgementsMarkdown),
    input.numberSections ? 1 : 0,
  ];
}

export async function createManuscript(pool: Pool, input: ManuscriptInput): Promise<number> {
  return withTransaction(pool, (connection) => createManuscriptIn(connection, input));
}

/** For a caller filling it in the same transaction. */
export async function createManuscriptIn(
  connection: PoolConnection,
  input: ManuscriptInput,
): Promise<number> {
  const slug = await uniqueSlug(
    slugify(input.title),
    async (candidate) => {
      const row = await queryOne<RowDataPacket & { id: number }>(
        connection,
        `SELECT id FROM content_item WHERE kind = 'manuscript' AND slug = ?`,
        [candidate],
      );
      return row !== null;
    },
    'manuscript',
  );

  const result = await execute(
    connection,
    `INSERT INTO content_item (kind, slug, title, summary, visibility, noindex, published_at)
     VALUES ('manuscript', ?, ?, ?, ?, ?, ?)`,
    [
      slug,
      input.title.trim(),
      text(input.summary),
      input.visibility,
      input.noindex ? 1 : 0,
      input.visibility === 'public' ? new Date() : null,
    ],
  );

  const id = result.insertId;
  await execute(
    connection,
    `INSERT INTO manuscript_detail
       (content_item_id, subtitle, author_name, degree, institution, submitted_on,
        abstract_markdown, acknowledgements_markdown, number_sections)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, ...detailParams(input)],
  );
  await savePartTexts(connection, id, input.partTexts ?? {});
  return id;
}

export async function updateManuscript(
  pool: Pool,
  id: number,
  input: ManuscriptInput,
): Promise<boolean> {
  return withTransaction(pool, async (connection) => {
    const existing = await queryOne<RowDataPacket & { id: number }>(
      connection,
      `SELECT id FROM content_item WHERE id = ? AND kind = 'manuscript' FOR UPDATE`,
      [id],
    );
    if (existing === null) return false;

    await execute(
      connection,
      `UPDATE content_item
          SET title = ?, summary = ?, visibility = ?, noindex = ?,
              published_at = CASE
                WHEN ? = 'public' AND published_at IS NULL THEN NOW(3)
                ELSE published_at
              END
        WHERE id = ?`,
      [
        input.title.trim(),
        text(input.summary),
        input.visibility,
        input.noindex ? 1 : 0,
        input.visibility,
        id,
      ],
    );

    await execute(
      connection,
      `UPDATE manuscript_detail
          SET subtitle = ?, author_name = ?, degree = ?, institution = ?, submitted_on = ?,
              abstract_markdown = ?, acknowledgements_markdown = ?, number_sections = ?
        WHERE content_item_id = ?`,
      [...detailParams(input), id],
    );
    await savePartTexts(connection, id, input.partTexts ?? {});
    return true;
  });
}

export async function deleteManuscript(pool: Pool, id: number): Promise<boolean> {
  // Sections and builds cascade; the essays themselves are untouched, which
  // is the point of a manuscript being an arrangement rather than a container.
  const result = await execute(
    pool,
    `DELETE FROM content_item WHERE id = ? AND kind = 'manuscript'`,
    [id],
  );
  return result.affectedRows > 0;
}

// --- Outline editing -------------------------------------------------------

export type AddSectionOutcome =
  | { ok: true; sectionId: number }
  | { ok: false; reason: 'already_present' | 'unknown_item' | 'self' };

export interface SectionOptions {
  depth?: number;
  role?: SectionRole;
  /** The length it is meant to have, in words. */
  wordTarget?: WordTarget | null;
}

export async function addSection(
  pool: Pool,
  manuscriptId: number,
  itemId: number,
  options: SectionOptions = {},
): Promise<AddSectionOutcome> {
  return withTransaction(pool, (connection) =>
    addSectionIn(connection, manuscriptId, itemId, options),
  );
}

/** For a caller placing several in one transaction. */
export async function addSectionIn(
  connection: PoolConnection,
  manuscriptId: number,
  itemId: number,
  options: SectionOptions = {},
): Promise<AddSectionOutcome> {
  if (manuscriptId === itemId) return { ok: false, reason: 'self' };
  const item = await queryOne<RowDataPacket & { id: number }>(
    connection,
    `SELECT id FROM content_item WHERE id = ? AND kind <> 'manuscript'`,
    [itemId],
  );
  if (item === null) return { ok: false, reason: 'unknown_item' };

  const existing = await queryOne<RowDataPacket & { id: number }>(
    connection,
    'SELECT id FROM manuscript_section WHERE manuscript_item_id = ? AND content_item_id = ?',
    [manuscriptId, itemId],
  );
  if (existing !== null) return { ok: false, reason: 'already_present' };

  const last = await queryOne<RowDataPacket & { position: number | null }>(
    connection,
    'SELECT MAX(position) AS position FROM manuscript_section WHERE manuscript_item_id = ?',
    [manuscriptId],
  );

  const result = await execute(
    connection,
    `INSERT INTO manuscript_section
       (manuscript_item_id, content_item_id, position, depth, role,
        word_target_low, word_target_high)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      manuscriptId,
      itemId,
      Number(last?.position ?? -1) + 1,
      Math.min(Math.max(options.depth ?? 0, 0), MAX_SECTION_DEPTH),
      options.role ?? 'body',
      options.wordTarget?.low ?? null,
      options.wordTarget?.high ?? null,
    ],
  );
  return { ok: true, sectionId: result.insertId };
}

export async function removeSection(
  db: Pool | PoolConnection,
  manuscriptId: number,
  sectionId: number,
): Promise<boolean> {
  const result = await execute(
    db,
    'DELETE FROM manuscript_section WHERE id = ? AND manuscript_item_id = ?',
    [sectionId, manuscriptId],
  );
  return result.affectedRows > 0;
}

export async function updateSection(
  db: Pool | PoolConnection,
  manuscriptId: number,
  sectionId: number,
  changes: { depth?: number; role?: SectionRole; titleOverride?: string },
): Promise<boolean> {
  const current = await queryOne<RowDataPacket & { depth: number; role: SectionRole }>(
    db,
    'SELECT depth, role FROM manuscript_section WHERE id = ? AND manuscript_item_id = ?',
    [sectionId, manuscriptId],
  );
  if (current === null) return false;

  const result = await execute(
    db,
    `UPDATE manuscript_section SET depth = ?, role = ?, title_override = ?
      WHERE id = ? AND manuscript_item_id = ?`,
    [
      Math.min(Math.max(changes.depth ?? Number(current.depth), 0), MAX_SECTION_DEPTH),
      changes.role ?? current.role,
      changes.titleOverride === undefined ? null : text(changes.titleOverride),
      sectionId,
      manuscriptId,
    ],
  );
  return result.affectedRows > 0;
}

/**
 * Moves a section one place earlier or later in reading order.
 *
 * Positions are rewritten densely afterwards, so repeated moves cannot drift
 * into sparse or colliding values.
 */
export async function moveSection(
  pool: Pool,
  manuscriptId: number,
  sectionId: number,
  direction: 'up' | 'down',
): Promise<boolean> {
  return withTransaction(pool, async (connection) => {
    const rows = await queryRows<RowDataPacket & { id: number }>(
      connection,
      `SELECT id FROM manuscript_section
        WHERE manuscript_item_id = ?
        ORDER BY position ASC, id ASC
        FOR UPDATE`,
      [manuscriptId],
    );

    const order = rows.map((row) => Number(row.id));
    const index = order.indexOf(sectionId);
    if (index === -1) return false;

    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= order.length) return false;

    [order[index], order[target]] = [order[target]!, order[index]!];

    for (const [position, id] of order.entries()) {
      await execute(connection, 'UPDATE manuscript_section SET position = ? WHERE id = ?', [
        position,
        id,
      ]);
    }
    return true;
  });
}

// --- Assembly --------------------------------------------------------------

/** An uploaded image the document shows, and where its bytes are stored. */
export interface EmbeddedImage {
  /** The address exactly as Pandoc will read it from the prose. */
  src: string;
  storageKey: string;
  /** Pandoc and TeX both decide what an image is from its extension. */
  extension: 'jpg' | 'png';
}

export interface AssembledDocument {
  markdown: string;
  bibliography: CslItem[];
  /**
   * Images to embed, each already checked against the build's viewer. An image
   * the prose names that is not here is replaced by its description.
   */
  images: EmbeddedImage[];
  sectionCount: number;
  wordCount: number;
  /** "Source needed" marks this document prints. */
  sourceNeededCount: number;
  /** The parts that were switched on for it, whether or not each had text. */
  parts: Part[];
  /** Titles of front- and back-matter pieces this audience has but the file does not. */
  sectionsLeftOut: string[];
  /** The chapter it holds, when it is not the whole. */
  chapter: { slug: string; title: string } | null;
  /** Cited sources the audience cannot see; a warning, not an error. */
  withheldCitations: string[];
  /**
   * Every content item whose content reached the document: the sections, in
   * outline order, then every source that reached the bibliography.
   *
   * Recorded so a published download can re-check, on every request, that all
   * of them are still published. The bytes are written once; this is what lets
   * the decision about them be made now rather than at compile time.
   *
   * A cited source is here because its catalogue reached the file: the CSL
   * record, and with it whatever `citableCsl` filled from a government record
   * -- cable and CREST numbers, a NARA location. Unpublishing the source must
   * take that out of public reach, and for bytes written once the only way is
   * to stop serving them. A citation the audience could not see is withheld
   * from the document and contributes nothing, so it is not recorded.
   *
   * The same holds for every other item whose catalogue text was printed: a
   * mention written without display text prints its target's title, and a
   * timeline block prints events, their places, and the events an undated one
   * is placed by. An embedded image records the item that owns its file. A
   * target printed only as the operator's own display text, or
   * withheld behind the marker, put nothing of its record in the file.
   */
  itemIds: number[];
}

/**
 * Demotes Markdown headings by `levels`, leaving fenced code untouched.
 *
 * A `#` inside a code fence is a comment in someone's shell example, not a
 * heading, and demoting it would corrupt the sample.
 */
export function demoteHeadings(markdown: string, levels: number): string {
  return levels <= 0 ? markdown : mapHeadings(markdown, (level) => level + levels);
}

/**
 * Moves a piece's headings so that its largest one is at `top`.
 *
 * Some pieces start at `#` and some at `##`. Demoting both by the same amount
 * leaves the second with a level missing under its title, which the contents
 * list and the section numbers then show.
 */
export function fitHeadings(markdown: string, top: number): string {
  let largest = 7;
  mapHeadings(markdown, (level) => {
    largest = Math.min(largest, level);
    return level;
  });
  return largest === 7 ? markdown : mapHeadings(markdown, (level) => level + top - largest);
}

function mapHeadings(markdown: string, levelFor: (level: number) => number): string {
  let inFence = false;
  let fenceMarker = '';

  return markdown
    .split('\n')
    .map((line) => {
      const fence = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence !== null) {
        const marker = fence[1]!;
        if (!inFence) {
          inFence = true;
          fenceMarker = marker[0]!;
        } else if (marker[0] === fenceMarker) {
          inFence = false;
        }
        return line;
      }
      if (inFence) return line;

      const heading = /^(#{1,6})(\s)/.exec(line);
      if (heading === null) return line;

      // Markdown has no heading beyond level 6; clamp rather than emit `#######`,
      // which Pandoc would render as literal text.
      const depth = Math.min(levelFor(heading[1]!.length), 6);
      return `${'#'.repeat(depth)}${line.slice(heading[1]!.length)}`;
    })
    .join('\n');
}

/**
 * Rewrites inline references for Pandoc.
 *
 * Citations become Pandoc citation syntax so `--citeproc` renders Chicago
 * footnotes and the bibliography. Mentions become plain text, except where the
 * target is itself a section of this manuscript, which becomes an internal
 * cross-reference.
 */
/**
 * What a withheld reference looks like in a compiled document.
 *
 * The brackets are escaped so Pandoc prints them rather than reading the text
 * as a reference link, and the wording is the one the web page and a withheld
 * citation already use, so a reader meets the same phrase everywhere.
 */
export const WITHHELD_IN_PANDOC = `\\[${WITHHELD_LABEL}\\]`;

/**
 * A page reference that Pandoc reads as text rather than as citation syntax.
 *
 * Inside `[@key, ...]` a semicolon starts another citation, `@` starts a key
 * and `[` opens a bracket. Unescaped, "45; see also 47" makes the whole
 * citation unparseable, and Pandoc prints it into the sentence beside an empty
 * footnote. A trailing backslash would escape the closing bracket instead.
 */
function pandocLocator(locator: string): string {
  return locator
    .replace(/(\\*)([;@[])/g, (_match, slashes: string, character: string) =>
      // An odd run of backslashes means the character is escaped already.
      slashes.length % 2 === 1 ? `${slashes}${character}` : `${slashes}\\${character}`,
    )
    .replace(/\\+$/, (slashes) => (slashes.length % 2 === 1 ? `${slashes}\\` : slashes));
}

/** An empty comment: ends one Markdown construct before the next, and prints nothing. */
const PANDOC_SEPARATOR = '<!-- -->';

/**
 * Rewrites this application's reference syntax into Pandoc's.
 *
 * Citations written directly against each other become **one** footnote. Side
 * by side, `[@a][@b]` is Markdown for a reference link, so Pandoc prints the
 * first as text; and Chicago puts several sources for one claim in a single
 * note, where two adjacent numbers would read as "12". For the same reason a
 * citation is separated from any bracket that touches it.
 *
 * A note in the author's own words is already Pandoc's syntax, `^[...]`, and
 * passes through. A citation inside one is written `@{key} [45]` rather than
 * `[@key, 45]`, which Pandoc would wrap in parentheses mid-sentence.
 *
 * `titles` and `citableSlugs` are both **already filtered for the build's
 * viewer** by `assembleDocument`; this function makes no visibility decision
 * of its own and must not be given an unfiltered map. A compiled file holds
 * many sections at once, so it is the one output where a substituted string
 * reaches every reader of the document at once.
 */
export function referencesToPandoc(
  markdown: string,
  sectionAnchors: ReadonlyMap<string, string>,
  titles: ReadonlyMap<string, string>,
  citableSlugs: ReadonlySet<string>,
): string {
  const references = parseReferences(markdown);
  if (references.length === 0) return markdown;

  const notes = locateNotes(markdown);
  const isInNote = (index: number): boolean =>
    notes.some((note) => index >= note.start && index < note.end);

  let result = '';
  let cursor = 0;
  let inNote = false;
  // Citations gathered so far for the footnote being built.
  let cluster: string[] = [];

  const closeCluster = (): void => {
    if (cluster.length === 0) return;
    if (inNote) {
      // `word@key` is an address rather than a citation, and a bracket after
      // the key would be read as its page.
      if (/[\p{L}\p{N}]$/u.test(result)) result += PANDOC_SEPARATOR;
      result += cluster.join('; ');
      if (/^\s*\[/.test(markdown.slice(cursor, cursor + 50))) result += PANDOC_SEPARATOR;
      cluster = [];
      return;
    }
    if (result.endsWith(']')) result += PANDOC_SEPARATOR;
    result += `[${cluster.join('; ')}]`;
    if (/^[[({:]/.test(markdown.slice(cursor, cursor + 1))) result += PANDOC_SEPARATOR;
    cluster = [];
  };

  for (const reference of references) {
    const citable = reference.kind === 'cite' && citableSlugs.has(reference.slug);
    const between = markdown.slice(cursor, reference.index);
    // Anything between two citations, a space included, keeps them apart. An
    // empty note is not on the page or in the document, so it does not.
    const isSideBySide =
      citable &&
      cluster.length > 0 &&
      (between === '' ||
        (!inNote &&
          isOnlyBlankNotes(between) &&
          (!between.includes('\n') || isPlainParagraph(markdown, cursor))));
    if (!isSideBySide) {
      closeCluster();
      result += between;
    }
    cursor = reference.index + reference.raw.length;
    inNote = isInNote(reference.index);

    if (reference.kind === 'cite') {
      // A source the viewer may not see is absent from the bibliography, so a
      // citation key here would render as a dangling `[@slug]` -- printing the
      // private source's slug into the document and pointing at nothing.
      if (!citableSlugs.has(reference.slug)) {
        result += WITHHELD_IN_PANDOC;
        continue;
      }
      // Pandoc citation keys accept our slug charset unchanged.
      const locator = reference.argument === undefined ? null : pandocLocator(reference.argument);
      cluster.push(
        inNote
          ? `@{${reference.slug}}${locator === null ? '' : ` [${locator}]`}`
          : `@${reference.slug}${locator === null ? '' : `, ${locator}`}`,
      );
      continue;
    }

    const key = `${targetKind(reference.kind)}:${reference.slug}`;
    // An absent entry means the reference resolved to nothing at all -- a
    // deleted target or a typo -- and the slug read as words is the operator's
    // own typing, with no record behind it to protect. A target that exists
    // but is withheld is present in the map, carrying the marker.
    const label = reference.argument ?? titles.get(key) ?? reference.slug.replace(/-/g, ' ');
    const anchor = sectionAnchors.get(key);
    const safe = inNote && label !== WITHHELD_IN_PANDOC ? escapeBrackets(label) : label;
    result += anchor === undefined ? safe : `[${safe}](#${anchor})`;
  }

  closeCluster();
  return result + markdown.slice(cursor);
}

/**
 * Whether two lines here may be joined without changing what they are.
 *
 * A line ends a heading or a table row, so anything that is not clearly a
 * paragraph is left as it stands. That costs a second footnote number at most.
 */
function isPlainParagraph(markdown: string, position: number): boolean {
  const before =
    markdown
      .slice(0, position)
      .split(/\n[^\S\n]*\n/)
      .at(-1) ?? '';
  const after = markdown.slice(position).split(/\n[^\S\n]*\n/, 1)[0] ?? '';
  return !/^\s*(?:[-+*:]\s|[#>=~`]|--|\d+[.)])|\|/m.test(
    (before + after).replace(/\[\[[^[\]]*\]\]/g, ''),
  );
}

function isOnlyBlankNotes(text: string): boolean {
  let length = 0;
  for (const { start, end } of locateNotes(text)) {
    if (!isBlankNote(text.slice(start, end))) return false;
    // With the three characters around it.
    length += end - start + 3;
  }
  return length === text.length;
}

/**
 * Makes a label safe inside a note, where an unmatched bracket ends it early.
 *
 * A bracket that is already escaped is left alone: a second backslash would
 * escape the first and set the bracket free again. A lone backslash at the end
 * would do the same to whatever follows the label.
 */
function escapeBrackets(label: string): string {
  return label.replace(/\\[^]|\\$|[[\]]/g, (found) => (found.length === 2 ? found : `\\${found}`));
}

const EMBEDDABLE_IMAGES: Readonly<Record<string, EmbeddedImage['extension']>> = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
});

/**
 * Resolves the uploaded images a document shows, for the build's viewer.
 *
 * `findServableFile` decides, exactly as it does for the same address on the
 * page: an image the audience may not see is left out, and its description
 * printed instead. That decision is made here because the worker makes none.
 *
 * Word and TeX take JPEG and PNG. Anything else -- a TIFF scan, a PDF -- is
 * shown through the `web` rendition the worker already made for the page.
 */
async function resolveImages(
  db: Pool | PoolConnection,
  sources: readonly string[],
  viewer: Viewer,
): Promise<EmbeddedImage[]> {
  const images: EmbeddedImage[] = [];

  for (const src of new Set(sources)) {
    const match = /^\/files\/(\d{1,15})\/([a-z0-9][a-z0-9-]{0,31})$/.exec(src);
    if (match === null) continue;
    const fileId = Number(match[1]);

    for (const variant of new Set([match[2]!, 'web'])) {
      const file = await findServableFile(db, fileId, variant, viewer);
      const extension = file === null ? undefined : EMBEDDABLE_IMAGES[file.mimeType];
      if (file === null || extension === undefined) continue;
      images.push({ src, storageKey: file.storageKey, extension });
      break;
    }
  }

  return images;
}

/** What is different about one compiled document. All of it optional. */
export interface DocumentChoices {
  /** The parts to print. Without it, the manuscript's usual choice. */
  parts?: ReadonlySet<Part>;
  /** Front- and back-matter sections to leave out. Without it, the usual choice. */
  sectionsOff?: ReadonlySet<number>;
  /** One top-level section, with the ones under it, instead of the whole. */
  chapterId?: number;
  /** Prints every mark for its author, instead of what others may see of them. */
  showMarks?: boolean;
}

/** The chapter asked for is not in the outline this viewer can see. */
export class UnknownChapterError extends Error {
  constructor() {
    super('no such chapter in this manuscript');
    this.name = 'UnknownChapterError';
  }
}

/** What decides which section is under which, and nothing about any of them. */
type Placement = Pick<SectionRecord, 'id' | 'depth' | 'role' | 'isOn'>;

/**
 * The shape of the whole outline, whoever is asking.
 *
 * Where one chapter ends is decided by the next one, which the viewer may not
 * be able to see: worked out from what they can see, its public sections would
 * join the chapter before it. Only ids of sections the viewer can see may leave
 * the functions that use this.
 */
async function outlineShape(db: Pool | PoolConnection, manuscriptId: number): Promise<Placement[]> {
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT id, depth, role, is_on FROM manuscript_section
      WHERE manuscript_item_id = ? ORDER BY position ASC, id ASC`,
    [manuscriptId],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    depth: Number(row.depth),
    role: row.role as SectionRole,
    isOn: row.is_on === 1,
  }));
}

/** The sections under `index`, itself first: deeper, and of the same role. */
function branchAt<Section extends Placement>(
  outline: readonly Section[],
  index: number,
): Section[] {
  const head = outline[index]!;
  const branch = [head];
  for (const section of outline.slice(index + 1)) {
    if (section.role !== head.role) continue;
    if (section.depth <= head.depth) break;
    branch.push(section);
  }
  return branch;
}

/**
 * The pieces of front and back matter that have a switch of their own.
 *
 * Chapters have none: leaving one out by accident would be a serious thing to
 * hand somebody, and one chapter alone is a choice of its own. A section under
 * another follows it.
 */
export function switchableSections<Section extends Placement>(
  outline: readonly Section[],
): Section[] {
  const followers = new Set<number>();
  return outline.filter((section, index) => {
    if (section.role === 'body' || followers.has(section.id)) return false;
    for (const member of branchAt(outline, index)) followers.add(member.id);
    return true;
  });
}

function printedSections(
  outline: readonly SectionRecord[],
  shape: readonly Placement[],
  sectionsOff: ReadonlySet<number> | undefined,
): SectionRecord[] {
  const left = new Set<number>();
  for (const section of switchableSections(shape)) {
    const isOff = sectionsOff === undefined ? !section.isOn : sectionsOff.has(section.id);
    if (!isOff) continue;
    for (const member of branchAt(shape, shape.indexOf(section))) left.add(member.id);
  }
  return outline.filter((section) => !left.has(section.id));
}

function chapterOf(
  outline: readonly SectionRecord[],
  shape: readonly Placement[],
  sectionId: number,
): SectionRecord[] | null {
  if (outline.find((section) => section.id === sectionId)?.depth !== 0) return null;
  const index = shape.findIndex((section) => section.id === sectionId);
  const members = new Set(branchAt(shape, index).map((section) => section.id));
  return outline.filter((section) => members.has(section.id));
}

/** Which chapter it is, or 0 for a piece that is not one. */
function chapterNumber(outline: readonly SectionRecord[], sectionId: number): number {
  const chapters = outline.filter((section) => section.role === 'body' && section.depth === 0);
  return chapters.findIndex((section) => section.id === sectionId) + 1;
}

/** A stable, Pandoc-safe anchor for a section heading. */
export function sectionAnchor(kind: string, slug: string): string {
  return `sec-${kind}-${slug}`;
}

/**
 * Replaces every timeline block with the plain Markdown it stands for.
 *
 * Assembled here, in TypeScript, from entries already filtered for the build's
 * audience -- so a public build's chronology contains only what an anonymous
 * reader could have seen a page at a time. Pandoc receives an ordinary list and
 * the worker learns nothing about visibility or about this syntax, which is the
 * seam the architecture depends on.
 *
 * Lines are replaced in place, last block first, so an earlier replacement
 * cannot shift the line numbers of a later one.
 */
export function timelinesToPandoc(
  markdown: string,
  entriesFor: ReadonlyMap<string, readonly TimelineEntry[]>,
): string {
  const blocks = locateTimelineBlocks(markdown);
  if (blocks.length === 0) return markdown;

  const lines = markdown.split('\n');

  for (const block of [...blocks].reverse()) {
    const entries = entriesFor.get(timelineDirectiveKey(block.directive)) ?? [];
    const replacement: string[] = [];

    if (block.directive.title !== null) {
      replacement.push(`**${block.directive.title}**`, '');
    }

    if (entries.length === 0) {
      replacement.push('*No events to show here.*');
    } else {
      for (const entry of entries) {
        const place = entry.place === null ? '' : ` (${entry.place.title})`;
        replacement.push(`- **${entry.dateLabel}** — ${entry.title}${place}`);
      }
    }

    lines.splice(block.startLine, block.endLine - block.startLine, ...replacement);
  }

  return lines.join('\n');
}

/**
 * Builds the whole document for one audience.
 *
 * The `viewer` argument is the safety mechanism: a public build is assembled
 * with an anonymous viewer, so it can only contain sections that viewer could
 * already read one page at a time.
 */
export async function assembleDocument(
  db: Pool | PoolConnection,
  manuscript: ManuscriptRecord,
  viewer: Viewer,
  choices: DocumentChoices = {},
): Promise<AssembledDocument> {
  const outline = await listSections(db, manuscript.id, viewer);
  const shape = await outlineShape(db, manuscript.id);
  const isWhole = choices.chapterId === undefined;
  const sections = isWhole
    ? printedSections(outline, shape, choices.sectionsOff)
    : chapterOf(outline, shape, choices.chapterId!);
  if (sections === null) throw new UnknownChapterError();

  const parts = await listParts(db, manuscript);
  const isPrinted = (part: Part): boolean => {
    if (!isWhole && part !== 'bibliography') return false;
    return choices.parts?.has(part) ?? parts.find((record) => record.part === part)!.isOn;
  };
  // Every text of the author's that is not a piece of the outline.
  const partTexts = new Map(
    parts.flatMap((record) =>
      record.body !== null && isPrinted(record.part) ? [[record.part, record.body] as const] : [],
    ),
  );
  const readable = choices.showMarks === true ? withPrintedMarks : withoutPrivateMarks;

  const bodies = new Map<number, string>();
  if (sections.length > 0) {
    const placeholders = sections.map(() => '?').join(', ');
    const rows = await queryRows<
      RowDataPacket & { content_item_id: number; body_markdown: string }
    >(
      db,
      `SELECT content_item_id, body_markdown FROM essay_detail
        WHERE content_item_id IN (${placeholders})`,
      sections.map((section) => section.itemId),
    );
    for (const row of rows) bodies.set(Number(row.content_item_id), String(row.body_markdown));
  }

  // Anchors let a mention of another section become a cross-reference.
  const anchors = new Map<string, string>();
  for (const section of sections) {
    anchors.set(`${section.kind}:${section.slug}`, sectionAnchor(section.kind, section.slug));
  }

  // Titles for every mention target, not just sections: a reference written
  // without display text must print the subject's name, not a de-hyphenated
  // slug. Resolved in one query across all bodies.
  const texts = [...bodies.values(), ...partTexts.values()];
  const allReferences = texts.flatMap((body) => parseReferences(body));
  const resolved = await resolveTargets(db, allReferences);

  // Filtered for this build's viewer, which for a public build is ANONYMOUS.
  // A catalogue title is never substituted for a reference the reader may not
  // follow: the prose named a slug, and the title is a different string the
  // operator never wrote into the sentence, which can say far more than they
  // did. A withheld target carries the marker rather than being left out, so
  // the fallback below stays reserved for a reference that resolved to
  // nothing -- the slug is no safer than the title for one that did.
  const titles = new Map(
    [...resolved].map(([key, row]) => [
      key,
      canView(viewer, row.visibility) ? row.title : WITHHELD_IN_PANDOC,
    ]),
  );

  // Every target whose catalogue title is about to be printed in place of
  // display text the operator did not write. Like a cited source, the title is
  // then in the file for good, so unpublishing the target has to stop the
  // file being served. A mention with its own display text prints only the
  // operator's words, and a withheld one prints the marker: neither is here.
  const printedTitleIds = allReferences.flatMap((reference) => {
    if (reference.kind === 'cite' || reference.argument !== undefined) return [];
    const row = resolved.get(`${targetKind(reference.kind)}:${reference.slug}`);
    return row !== undefined && canView(viewer, row.visibility) ? [Number(row.id)] : [];
  });
  for (const section of sections) {
    // A section's title in this manuscript wins over its own title. Every
    // section survived the viewer's filter in `listSections`, so this cannot
    // reintroduce a title the marker just withheld.
    titles.set(`${section.kind}:${section.slug}`, section.title);
  }

  // Timeline blocks resolve against the SAME viewer the sections were selected
  // with, so a public build's chronologies can hold nothing a public reader
  // could not already have read.
  const timelineEntries = await resolveTimelineDirectives(
    db,
    texts.flatMap((body) => parseTimelineDirectives(body)),
    viewer,
  );

  // A chronology prints each event's title and date, its place's title, and
  // the anchors an undated event is placed by -- whose dates also decided
  // where it sits in the list. All of them are recorded.
  const timelineItemIds = [...timelineEntries.values()].flatMap((entries) =>
    entries.flatMap((entry) => [
      entry.id,
      ...(entry.place === null ? [] : [entry.place.id]),
      ...(entry.bounds === null
        ? []
        : [...entry.bounds.after, ...entry.bounds.before].map((anchor) => anchor.id)),
    ]),
  );

  // Resolved BEFORE the sections are rewritten, because the rewrite has to
  // know which citations it may emit. Only sources the viewer may see reach
  // the bibliography; a citation to one they may not see would otherwise
  // become a `[@slug]` key pointing at nothing, printing the private source's
  // slug into the document.
  const citedSlugs = new Set(
    allReferences.filter((reference) => reference.kind === 'cite').map((r) => r.slug),
  );
  const bibliography: CslItem[] = [];
  const withheldCitations: string[] = [];
  const citableSlugs = new Set<string>();
  const citedSourceIds: number[] = [];

  if (citedSlugs.size > 0) {
    const slugs = [...citedSlugs];
    const placeholders = slugs.map(() => '?').join(', ');
    const visible = visibilityFilter(viewer, 'ci');
    const rows = await queryRows<RowDataPacket & { id: number; slug: string; csl_json: unknown }>(
      db,
      `SELECT ci.id, ci.slug, sd.csl_json, ${governmentSelectColumns('gr')}
         FROM content_item ci
         JOIN source_detail sd ON sd.content_item_id = ci.id
         LEFT JOIN source_government_record gr ON gr.content_item_id = ci.id
        WHERE ci.kind = 'source' AND ci.slug IN (${placeholders}) AND ${visible.sql}`,
      [...slugs, ...visible.params],
    );

    for (const row of rows) {
      citableSlugs.add(String(row.slug));
      citedSourceIds.push(Number(row.id));
      bibliography.push(citableCsl(parseStoredCslItem(row.csl_json), governmentRecordFromRow(row)));
    }
    for (const slug of slugs) if (!citableSlugs.has(slug)) withheldCitations.push(slug);
  }

  const images = await resolveImages(
    db,
    texts.flatMap((body) => imageSources(body)),
    viewer,
  );

  // Timelines first: a block becomes ordinary Markdown, which the reference
  // rewrite then walks like any other prose.
  const toPandoc = (written: string, topHeading: number): string =>
    referencesToPandoc(
      timelinesToPandoc(fitHeadings(readable(written), topHeading), timelineEntries),
      anchors,
      titles,
      citableSlugs,
    )
      // Blank lines only: the spaces before a first line can make it code.
      .replace(/^(?:[^\S\n]*\n)+/, '')
      .trimEnd();

  const printed: string[] = [];
  const printPart = (part: Part, content: string | null): void => {
    if (content !== null && isPrinted(part)) printed.push(partMarker(part), content);
  };
  const printWritten = (part: Part): void => {
    const written = partTexts.get(part);
    if (written === undefined) return;
    printPart(part, `# ${PART_LABELS[part]}\n\n${toPandoc(written, 2)}`);
  };
  const printSections = (role: SectionRole, marker: string): void => {
    const group = sections.filter((section) => section.role === role);
    if (group.length === 0) return;
    printed.push(marker);
    for (const section of group) {
      const level = Math.min(section.depth + 1, 6);
      const anchor = sectionAnchor(section.kind, section.slug);
      printed.push(
        `${'#'.repeat(level)} ${section.title} {#${anchor}}\n\n` +
          toPandoc(bodies.get(section.itemId) ?? '', section.depth + 2),
      );
    }
  };

  const committee = partTexts.get('committee');
  const dedication = partTexts.get('dedication');
  printPart('title_page', titlePage(manuscript));
  printPart('copyright', copyrightPage(manuscript, new Date().toISOString()));
  printPart(
    'committee',
    committee === undefined
      ? null
      : committeePage(manuscript, committee, (line) => toPandoc(line, 2)),
  );
  printWritten('abstract');
  printPart('dedication', dedication === undefined ? null : toPandoc(dedication, 2));
  printWritten('acknowledgments');
  printPart('contents', '');
  printPart('tables', '');
  printPart('figures', '');
  printWritten('abbreviations');
  printWritten('translation_note');
  printSections('front_matter', partMarker('front_section'));
  printSections(
    'body',
    // A chapter printed alone keeps the number it has in the whole.
    partMarker('main', isWhole ? {} : { number: chapterNumber(outline, choices.chapterId!) }),
  );
  printSections('appendix', partMarker('appendix'));
  printSections('back_matter', partMarker('back_section'));
  if (bibliography.length > 0) {
    printPart('bibliography', `# ${PART_LABELS.bibliography}\n\n::: {#refs}\n:::`);
  }
  printWritten('vita');

  return {
    markdown: printed.filter((piece) => piece !== '').join('\n\n'),
    bibliography,
    images,
    sectionCount: sections.length,
    wordCount: [...bodies.values()].reduce((total, body) => total + countWords(body), 0),
    sourceNeededCount: texts.reduce((total, body) => total + countSourceNeeded(body), 0),
    parts: PARTS.filter(isPrinted),
    sectionsLeftOut: isWhole
      ? outline.filter((section) => !sections.includes(section)).map((section) => section.title)
      : [],
    chapter: isWhole ? null : { slug: sections[0]!.slug, title: sections[0]!.title },
    withheldCitations,
    // Once each: the outline accepts any item, a source included, and a source
    // that is both a section and cited would otherwise be recorded twice --
    // which the table's primary key refuses, failing the whole build.
    itemIds: [
      ...new Set([
        ...sections.map((section) => section.itemId),
        ...citedSourceIds,
        ...printedTitleIds,
        ...timelineItemIds,
      ]),
    ],
  };
}
