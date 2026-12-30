/**
 * What the administrator sees first: where they were, what is waiting, and how
 * far the dissertation has come.
 *
 * Every read here is for the administrator. It answers with nothing for
 * anybody else, and still applies `visibilityFilter` like every other read, so
 * that calling one of these from a public page could not disclose anything.
 */
import type { RowDataPacket } from 'mysql2/promise';
import {
  limitOffsetClause,
  queryOne,
  queryRows,
  type Pool,
  type PoolConnection,
} from '../db/pool.js';
import type { EssayStatus } from './essays.js';
import { listManuscripts, listSections, type SectionRecord } from './manuscripts.js';
import { describeOutline, type OutlineEntry } from './outline.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';

type Db = Pool | PoolConnection;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function count(amount: number, unit: string): string {
  return `${amount} ${unit}${amount === 1 ? '' : 's'} ago`;
}

/**
 * How long ago something happened.
 *
 * An interval and not a clock time, because the server does not know the
 * reader's time zone. Beyond a month it is the date, which is out by a day at
 * most and no longer the point.
 */
export function agoLabel(then: Date, now: Date = new Date()): string {
  const elapsed = now.getTime() - then.getTime();
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return count(Math.floor(elapsed / MINUTE), 'minute');
  if (elapsed < DAY) return count(Math.floor(elapsed / HOUR), 'hour');
  if (elapsed < 31 * DAY) return count(Math.floor(elapsed / DAY), 'day');
  return `on ${then.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })}`;
}

export interface RecentPiece {
  id: number;
  title: string;
  status: EssayStatus;
  wordCount: number;
  marks: number;
  /** Typed and autosaved, but not saved as a version yet. */
  hasDraft: boolean;
  workedOn: Date;
  /** A manuscript it belongs to, or null. */
  manuscriptTitle: string | null;
}

/**
 * The essays last written in, newest first.
 *
 * By the newest version or working copy, not by `content_item.updated_at`:
 * publishing a chapter changes that column, and is not writing.
 */
export async function listRecentPieces(db: Db, viewer: Viewer, limit = 5): Promise<RecentPiece[]> {
  if (!isAdmin(viewer)) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const container = visibilityFilter(viewer, 'mi');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT recent.*, GREATEST(recent.saved_at, COALESCE(recent.draft_at, recent.saved_at)) AS worked_on
       FROM (SELECT ci.id, ci.title, ed.status, ed.word_count, d.updated_at AS draft_at,
                    COALESCE((SELECT MAX(er.created_at) FROM essay_revision er
                               WHERE er.content_item_id = ci.id), ci.created_at) AS saved_at,
                    (SELECT COUNT(*) FROM writing_mark wm
                      WHERE wm.content_item_id = ci.id) AS marks,
                    (SELECT MIN(mi.title) FROM manuscript_section ms
                       JOIN content_item mi ON mi.id = ms.manuscript_item_id
                      WHERE ms.content_item_id = ci.id AND ${container.sql}) AS manuscript_title
               FROM content_item ci
               JOIN essay_detail ed ON ed.content_item_id = ci.id
               LEFT JOIN essay_draft d ON d.content_item_id = ci.id
              WHERE ci.kind = 'essay' AND ${visible.sql}) recent
      ORDER BY worked_on DESC, recent.id DESC
      ${limitOffsetClause(limit, 0)}`,
    [...container.params, ...visible.params],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    title: String(row.title),
    status: row.status as EssayStatus,
    wordCount: Number(row.word_count),
    marks: Number(row.marks),
    hasDraft: row.draft_at !== null,
    workedOn: row.worked_on as Date,
    manuscriptTitle: row.manuscript_title === null ? null : String(row.manuscript_title),
  }));
}

export interface CommentedPiece {
  id: number;
  title: string;
  comments: number;
}

/** Essays with a reader's comment that has not been dealt with. */
export async function listCommentedPieces(db: Db, viewer: Viewer): Promise<CommentedPiece[]> {
  if (!isAdmin(viewer)) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.id, ci.title, COUNT(*) AS comments
       FROM essay_share_comment c
       JOIN content_item ci ON ci.id = c.content_item_id
      WHERE c.resolved_at IS NULL AND ${visible.sql}
      GROUP BY ci.id, ci.title
      ORDER BY MAX(c.created_at) DESC, ci.id DESC`,
    visible.params,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    title: String(row.title),
    comments: Number(row.comments),
  }));
}

export interface ManuscriptProgress {
  id: number;
  title: string;
  words: number;
  /** Essays in the outline, and how many are called final. */
  pieces: number;
  finished: number;
  /** Written and wanted, over the pieces that have a target. Null when none has. */
  target: { written: number; wanted: number } | null;
}

/**
 * Adds up an outline without counting anything twice.
 *
 * A target covers a piece and the sections under it, so once one is met on the
 * way down, the targets below it are part of it and are passed over.
 */
export function summarizeOutline(
  outline: readonly OutlineEntry[],
): Omit<ManuscriptProgress, 'id' | 'title'> {
  let written = 0;
  let wanted = 0;
  let within: number | null = null;
  for (const piece of outline) {
    if (within !== null && piece.depth > within) continue;
    within = null;
    if (piece.wordTarget === null) continue;
    within = piece.depth;
    written += piece.totalWords;
    wanted += piece.wordTarget.low;
  }
  const essays = outline.filter((piece) => piece.status !== null);
  return {
    words: outline.reduce((total, piece) => total + piece.wordCount, 0),
    pieces: essays.length,
    finished: essays.filter((piece) => piece.status === 'final').length,
    target: wanted === 0 ? null : { written, wanted },
  };
}

export async function listManuscriptProgress(
  db: Db,
  viewer: Viewer,
): Promise<ManuscriptProgress[]> {
  if (!isAdmin(viewer)) return [];
  const progress: ManuscriptProgress[] = [];
  for (const manuscript of await listManuscripts(db, viewer)) {
    const sections: SectionRecord[] = await listSections(db, manuscript.id, viewer);
    const outline = await describeOutline(db, viewer, sections);
    progress.push({ id: manuscript.id, title: manuscript.title, ...summarizeOutline(outline) });
  }
  return progress;
}

export interface Holdings {
  source: number;
  essay: number;
  artifact: number;
  person: number;
  organization: number;
  place: number;
  event: number;
}

/** How many of each kind there are. */
export async function countHoldings(db: Db, viewer: Viewer): Promise<Holdings> {
  const holdings: Holdings = {
    source: 0,
    essay: 0,
    artifact: 0,
    person: 0,
    organization: 0,
    place: 0,
    event: 0,
  };
  if (!isAdmin(viewer)) return holdings;
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { kind: string; total: number }>(
    db,
    `SELECT ci.kind, COUNT(*) AS total FROM content_item ci
      WHERE ${visible.sql} GROUP BY ci.kind`,
    visible.params,
  );
  for (const row of rows) {
    if (row.kind in holdings) holdings[row.kind as keyof Holdings] = Number(row.total);
  }
  return holdings;
}

export interface WaitingImports {
  /** Read by the worker, and waiting for the operator to confirm. */
  ready: number;
  failed: number;
}

/** Word documents that were brought in and not yet dealt with. */
export async function countWaitingImports(db: Db, viewer: Viewer): Promise<WaitingImports> {
  if (!isAdmin(viewer)) return { ready: 0, failed: 0 };
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT COALESCE(SUM(state = 'ready'), 0) AS ready,
            COALESCE(SUM(state = 'failed'), 0) AS failed
       FROM word_import`,
  );
  return { ready: Number(row?.ready ?? 0), failed: Number(row?.failed ?? 0) };
}

/** The same for the texts of sources. */
export async function countWaitingTexts(db: Db, viewer: Viewer): Promise<WaitingImports> {
  if (!isAdmin(viewer)) return { ready: 0, failed: 0 };
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT COALESCE(SUM(state = 'ready'), 0) AS ready,
            COALESCE(SUM(state = 'failed'), 0) AS failed
       FROM source_text_import`,
  );
  return { ready: Number(row?.ready ?? 0), failed: Number(row?.failed ?? 0) };
}

/** Drafts further back than the recent pieces: typed, and never saved. */
export async function listUnsavedDrafts(
  db: Db,
  viewer: Viewer,
): Promise<{ id: number; title: string }[]> {
  if (!isAdmin(viewer)) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.id, ci.title FROM essay_draft d
       JOIN content_item ci ON ci.id = d.content_item_id
      WHERE ${visible.sql} ORDER BY d.updated_at DESC, ci.id`,
    visible.params,
  );
  return rows.map((row) => ({ id: Number(row.id), title: String(row.title) }));
}

/** Manuscripts whose newest build failed. One that a later build put right is over. */
export async function listFailedBuilds(
  db: Db,
  viewer: Viewer,
): Promise<{ id: number; title: string }[]> {
  if (!isAdmin(viewer)) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.id, ci.title FROM manuscript_build b
       JOIN content_item ci ON ci.id = b.manuscript_item_id
      WHERE b.state = 'failed' AND ${visible.sql}
        AND NOT EXISTS (SELECT 1 FROM manuscript_build later
                         WHERE later.manuscript_item_id = b.manuscript_item_id
                           AND later.id > b.id)
      ORDER BY b.id DESC`,
    visible.params,
  );
  return rows.map((row) => ({ id: Number(row.id), title: String(row.title) }));
}

/** How far ahead a review link counts as about to end. */
export const SHARE_WARNING_DAYS = 7;

export interface EndingShare {
  essayId: number;
  title: string;
  label: string | null;
  expiresAt: Date;
}

/** Live review links that end within the warning window. */
export async function listEndingShares(
  db: Db,
  viewer: Viewer,
  now: Date = new Date(),
): Promise<EndingShare[]> {
  if (!isAdmin(viewer)) return [];
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.id, ci.title, s.label, s.expires_at FROM essay_share s
       JOIN content_item ci ON ci.id = s.content_item_id
      WHERE s.revoked_at IS NULL AND s.expires_at > ? AND s.expires_at <= ? AND ${visible.sql}
      ORDER BY s.expires_at, s.id`,
    [now, new Date(now.getTime() + SHARE_WARNING_DAYS * DAY), ...visible.params],
  );
  return rows.map((row) => ({
    essayId: Number(row.id),
    title: String(row.title),
    label: row.label === null ? null : String(row.label),
    expiresAt: row.expires_at as Date,
  }));
}

/** "within a day", "in 4 days": when something ahead will happen. */
export function untilLabel(then: Date, now: Date = new Date()): string {
  const left = then.getTime() - now.getTime();
  if (left < DAY) return 'within a day';
  const days = Math.floor(left / DAY);
  return `in ${days} day${days === 1 ? '' : 's'}`;
}

/** What the newest finished Zotero sync failed with, or null if it did not. */
export async function findFailedSync(
  db: Db,
  viewer: Viewer,
): Promise<{ error: string | null } | null> {
  if (!isAdmin(viewer)) return null;
  const row = await queryOne<RowDataPacket>(
    db,
    `SELECT state, last_error FROM job
      WHERE kind = 'zotero.sync' AND state IN ('succeeded', 'failed')
      ORDER BY updated_at DESC, id DESC LIMIT 1`,
  );
  if (row?.state !== 'failed') return null;
  return { error: row.last_error === null ? null : String(row.last_error) };
}
