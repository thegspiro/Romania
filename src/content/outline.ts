/**
 * Working on an outline: moving pieces, and how far along each one is.
 *
 * The outline is a flat ordered list with a depth, so a chapter's sections are
 * the deeper rows straight after it. Every move here takes that whole branch
 * along, which is what a person dragging a chapter means.
 *
 * Administrator only. Status, targets and open marks say what is unfinished;
 * the public reads in `manuscripts.ts` know nothing of them.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryRows, withTransaction, type Pool, type PoolConnection } from '../db/pool.js';
import type { EssayStatus } from './essays.js';
import {
  MAX_SECTION_DEPTH,
  addSectionIn,
  updateSection,
  type AddSectionOutcome,
  type SectionRecord,
  type SectionRole,
} from './manuscripts.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';

export interface OutlineRow {
  id: number;
  depth: number;
}

export type MoveOutcome = 'moved' | 'unchanged' | 'unknown_section' | 'too_deep';

/** The end of the branch starting at `index`: the first row outside it. */
function branchEnd(rows: readonly OutlineRow[], index: number): number {
  let end = index + 1;
  while (end < rows.length && rows[end]!.depth > rows[index]!.depth) end += 1;
  return end;
}

/**
 * The outline with one branch moved in front of `before`, or to the end when
 * that is null.
 *
 * The depth asked for is held to what the place allows. It can be at most one
 * below the piece above, and at least that of the piece after it, which would
 * otherwise become part of what was dropped there.
 */
export function placeBranch(
  rows: readonly OutlineRow[],
  id: number,
  before: number | null,
  depth: number,
): OutlineRow[] | Exclude<MoveOutcome, 'moved'> {
  const start = rows.findIndex((row) => row.id === id);
  if (start === -1) return 'unknown_section';
  const end = branchEnd(rows, start);
  const branch = rows.slice(start, end);
  // Dropped on itself or on one of its own sections: it is already there.
  const target = branch.some((row) => row.id === before) ? (rows[end]?.id ?? null) : before;

  const rest = [...rows.slice(0, start), ...rows.slice(end)];
  const at = target === null ? rest.length : rest.findIndex((row) => row.id === target);
  if (at === -1) return 'unknown_section';

  const above = rest[at - 1];
  const highest = above === undefined ? 0 : Math.min(above.depth + 1, MAX_SECTION_DEPTH);
  const lowest = Math.min(rest[at]?.depth ?? 0, highest);
  const placed = Math.min(Math.max(depth, lowest), highest);
  const shift = placed - rows[start]!.depth;
  if (branch.some((row) => row.depth + shift > MAX_SECTION_DEPTH)) return 'too_deep';

  const result = [
    ...rest.slice(0, at),
    ...branch.map((row) => ({ id: row.id, depth: row.depth + shift })),
    ...rest.slice(at),
  ];
  return result.every(
    (row, index) => row.id === rows[index]!.id && row.depth === rows[index]!.depth,
  )
    ? 'unchanged'
    : result;
}

export const STEPS = ['up', 'down', 'in', 'out'] as const;
export type Step = (typeof STEPS)[number];

/** Where one press of an arrow puts a branch, or null when it cannot go there. */
export function stepTarget(
  rows: readonly OutlineRow[],
  id: number,
  step: Step,
): { before: number | null; depth: number } | null {
  const start = rows.findIndex((row) => row.id === id);
  if (start === -1) return null;
  const { depth } = rows[start]!;
  const end = branchEnd(rows, start);
  const idAt = (index: number): number | null => rows[index]?.id ?? null;
  /** The nearest row above that is no deeper than `limit`. */
  const above = (limit: number): number => {
    let index = start - 1;
    while (index >= 0 && rows[index]!.depth > limit) index -= 1;
    return index;
  };

  switch (step) {
    case 'up': {
      const index = above(depth);
      // The first section of the first chapter has no chapter to go up into.
      if (index === -1 || (index === 0 && rows[0]!.depth < depth)) return null;
      return { before: idAt(index), depth };
    }
    case 'down': {
      const next = rows[end];
      if (next === undefined) return null;
      // Past the next piece with all of its sections, or, at the end of a
      // chapter, into the start of the one after.
      return { before: idAt(next.depth === depth ? branchEnd(rows, end) : end + 1), depth };
    }
    case 'in': {
      const index = above(depth);
      if (index === -1 || rows[index]!.depth < depth) return null;
      return { before: idAt(end), depth: depth + 1 };
    }
    case 'out': {
      const parent = above(depth - 1);
      if (depth === 0) return null;
      // After the whole of what it was part of, so the sections that followed
      // it stay where they are.
      return {
        before: parent === -1 ? idAt(end) : idAt(branchEnd(rows, parent)),
        depth: depth - 1,
      };
    }
  }
}

async function lockOutline(
  connection: PoolConnection,
  manuscriptId: number,
): Promise<OutlineRow[]> {
  const rows = await queryRows<RowDataPacket & OutlineRow>(
    connection,
    `SELECT id, depth FROM manuscript_section
      WHERE manuscript_item_id = ?
      ORDER BY position ASC, id ASC
      FOR UPDATE`,
    [manuscriptId],
  );
  return rows.map((row) => ({ id: Number(row.id), depth: Number(row.depth) }));
}

/** Positions are rewritten densely, so moves cannot drift into colliding ones. */
async function writeOutline(
  connection: PoolConnection,
  rows: readonly OutlineRow[],
): Promise<void> {
  for (const [position, row] of rows.entries()) {
    await execute(
      connection,
      'UPDATE manuscript_section SET position = ?, depth = ? WHERE id = ?',
      [position, row.depth, row.id],
    );
  }
}

/**
 * A piece under another is in the same part of the document as that one.
 *
 * A document prints its parts one after another, each from the pieces of its
 * own role. A piece dropped under an appendix but still marked as main text
 * would be printed with the chapters, and stay when the appendix is off.
 */
async function joinPart(
  connection: PoolConnection,
  before: readonly OutlineRow[],
  after: readonly OutlineRow[],
  id: number,
): Promise<void> {
  const parent = parentOf(after, id);
  // Moved among the sections of one piece, it stays what the author made it.
  if (parent === null || parent === parentOf(before, id)) return;
  const role = await roleOf(connection, parent);
  if (role !== null) await setRole(connection, after, id, role);
}

/** The piece another one is a section of, or null for one at the top. */
function parentOf(rows: readonly OutlineRow[], id: number): number | null {
  const start = rows.findIndex((row) => row.id === id);
  let parent = start - 1;
  while (parent >= 0 && rows[parent]!.depth >= rows[start]!.depth) parent -= 1;
  return rows[parent]?.id ?? null;
}

async function roleOf(connection: PoolConnection, id: number): Promise<SectionRole | null> {
  const [row] = await queryRows<RowDataPacket & { role: SectionRole }>(
    connection,
    'SELECT role FROM manuscript_section WHERE id = ?',
    [id],
  );
  return row?.role ?? null;
}

/** Sections that were in the same part follow; one put elsewhere on purpose stays. */
async function setRole(
  connection: PoolConnection,
  rows: readonly OutlineRow[],
  id: number,
  role: SectionRole,
): Promise<void> {
  const previous = await roleOf(connection, id);
  const start = rows.findIndex((row) => row.id === id);
  const branch = rows.slice(start, branchEnd(rows, start));
  await execute(
    connection,
    `UPDATE manuscript_section SET role = ?
      WHERE role = ? AND id IN (${branch.map(() => '?').join(', ')})`,
    [role, previous, ...branch.map((row) => row.id)],
  );
}

/** Changes a piece. Its sections go to the part of the document it goes to. */
export async function changePiece(
  pool: Pool,
  manuscriptId: number,
  sectionId: number,
  changes: Parameters<typeof updateSection>[3],
): Promise<boolean> {
  return withTransaction(pool, async (connection) => {
    const rows = await lockOutline(connection, manuscriptId);
    if (!rows.some((row) => row.id === sectionId)) return false;
    if (changes.role !== undefined) await setRole(connection, rows, sectionId, changes.role);
    return updateSection(connection, manuscriptId, sectionId, changes);
  });
}

/** Moves a piece and its sections in front of another, or to the end. */
export async function moveBranch(
  pool: Pool,
  manuscriptId: number,
  sectionId: number,
  to: { before: number | null; depth: number },
): Promise<MoveOutcome> {
  return withTransaction(pool, async (connection) => {
    const rows = await lockOutline(connection, manuscriptId);
    const result = placeBranch(rows, sectionId, to.before, to.depth);
    if (typeof result === 'string') return result;
    await writeOutline(connection, result);
    await joinPart(connection, rows, result, sectionId);
    return 'moved';
  });
}

/** One place up or down, or one level in or out, with its sections. */
export async function stepBranch(
  pool: Pool,
  manuscriptId: number,
  sectionId: number,
  step: Step,
): Promise<MoveOutcome> {
  return withTransaction(pool, async (connection) => {
    const rows = await lockOutline(connection, manuscriptId);
    if (!rows.some((row) => row.id === sectionId)) return 'unknown_section';
    const to = stepTarget(rows, sectionId, step);
    if (to === null) return 'unchanged';
    const result = placeBranch(rows, sectionId, to.before, to.depth);
    if (typeof result === 'string') return result;
    await writeOutline(connection, result);
    await joinPart(connection, rows, result, sectionId);
    return 'moved';
  });
}

/** Adds a piece where it was dropped, or at the end. */
export async function addPiece(
  pool: Pool,
  manuscriptId: number,
  itemId: number,
  options: { before: number | null; depth: number; role: SectionRole },
): Promise<AddSectionOutcome> {
  return withTransaction(pool, async (connection) => {
    const outcome = await addSectionIn(connection, manuscriptId, itemId, { role: options.role });
    if (!outcome.ok) return outcome;
    const rows = await lockOutline(connection, manuscriptId);
    const result = placeBranch(rows, outcome.sectionId, options.before, options.depth);
    // A place that has gone since the page was opened leaves it at the end.
    if (typeof result !== 'string') await writeOutline(connection, result);
    await joinPart(connection, [], typeof result === 'string' ? rows : result, outcome.sectionId);
    return outcome;
  });
}

/**
 * Takes a piece out of the outline. Its sections stay, one level up: left at
 * their depth they would silently become part of the chapter before.
 */
export async function removePiece(
  pool: Pool,
  manuscriptId: number,
  sectionId: number,
): Promise<boolean> {
  return withTransaction(pool, async (connection) => {
    const rows = await lockOutline(connection, manuscriptId);
    const start = rows.findIndex((row) => row.id === sectionId);
    if (start === -1) return false;
    const end = branchEnd(rows, start);
    await execute(connection, 'DELETE FROM manuscript_section WHERE id = ?', [sectionId]);
    await writeOutline(
      connection,
      rows
        .map((row, index) =>
          index > start && index < end ? { id: row.id, depth: row.depth - 1 } : row,
        )
        .filter((row) => row.id !== sectionId),
    );
    return true;
  });
}

// --- How far along it is ----------------------------------------------------

export interface PieceProgress {
  /** Null for a piece that is not an essay. */
  status: EssayStatus | null;
  marks: number;
}

export interface OutlineEntry extends SectionRecord, PieceProgress {
  hasSections: boolean;
  /** Its own words and those of its sections, which is what a target is for. */
  totalWords: number;
}

export async function describeOutline(
  db: Pool | PoolConnection,
  viewer: Viewer,
  sections: readonly SectionRecord[],
): Promise<OutlineEntry[]> {
  const progress = new Map<number, PieceProgress>();
  if (isAdmin(viewer) && sections.length > 0) {
    const rows = await queryRows<RowDataPacket>(
      db,
      `SELECT ci.id, ed.status,
              (SELECT COUNT(*) FROM writing_mark wm WHERE wm.content_item_id = ci.id) AS marks
         FROM content_item ci
         LEFT JOIN essay_detail ed ON ed.content_item_id = ci.id
        WHERE ci.id IN (${sections.map(() => '?').join(', ')})`,
      sections.map((section) => section.itemId),
    );
    for (const row of rows) {
      progress.set(Number(row.id), {
        status: (row.status as EssayStatus | null) ?? null,
        marks: Number(row.marks),
      });
    }
  }
  return sections.map((section, index) => {
    const end = branchEnd(sections, index);
    return {
      ...section,
      ...(progress.get(section.itemId) ?? { status: null, marks: 0 }),
      hasSections: end > index + 1,
      totalWords: sections.slice(index, end).reduce((total, member) => total + member.wordCount, 0),
    };
  });
}

export interface UnplacedPiece {
  id: number;
  title: string;
  wordCount: number;
  /** In another manuscript, though not in this one. */
  isElsewhere: boolean;
}

/** Essays that are not in this outline, those in no outline at all first. */
export async function listUnplaced(
  db: Pool | PoolConnection,
  viewer: Viewer,
  manuscriptId: number,
): Promise<UnplacedPiece[]> {
  if (!isAdmin(viewer)) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.id, ci.title, ed.word_count,
            EXISTS (SELECT 1 FROM manuscript_section o WHERE o.content_item_id = ci.id) AS elsewhere
       FROM content_item ci
       JOIN essay_detail ed ON ed.content_item_id = ci.id
      WHERE ${visible.sql}
        AND NOT EXISTS (SELECT 1 FROM manuscript_section ms
                         WHERE ms.content_item_id = ci.id AND ms.manuscript_item_id = ?)
      ORDER BY elsewhere ASC, ci.title ASC, ci.id ASC`,
    [...visible.params, manuscriptId],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    title: String(row.title),
    wordCount: Number(row.word_count),
    isElsewhere: Number(row.elsewhere) === 1,
  }));
}
