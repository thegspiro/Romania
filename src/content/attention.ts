/**
 * What the dashboard says needs the operator's attention.
 *
 * Every read here is a question the operator would otherwise answer by
 * opening each chapter, outline and import in turn: is there typing nobody
 * saved, did a document fail to compile, has a reviewer written something,
 * is a link about to stop working, did a sync fail. Nothing here writes, and
 * nothing here is a new record of anything -- each list is a view of rows the
 * pages it links to already show.
 *
 * The page is behind the admin guard, but every read still takes a `Viewer`
 * and applies `visibilityFilter` to the item it names, so this file holds no
 * second answer to "may this viewer see this?". For an administrator the
 * filter is a true predicate and changes nothing.
 */

import type { RowDataPacket } from 'mysql2/promise';
import { limitOffsetClause, queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { visibilityFilter, type Viewer } from './visibility.js';
import { countOpenMarks, type MarkCounts } from './writing-marks.js';

/** How far ahead a share link counts as about to expire. */
export const SHARE_EXPIRY_WARNING_DAYS = 7;

/** How many rows one list shows before it says how many more there are. */
export const ATTENTION_LIST_LIMIT = 10;

export interface UnsavedDraft {
  essayId: number;
  title: string;
  updatedAt: Date;
}

export interface FailedBuild {
  manuscriptId: number;
  title: string;
  buildId: number;
  failedAt: Date;
}

export interface OpenComments {
  essayId: number;
  title: string;
  open: number;
}

export interface ExpiringShare {
  essayId: number;
  title: string;
  label: string | null;
  expiresAt: Date;
}

export interface PendingImport {
  id: number;
  filename: string;
  state: 'ready' | 'failed';
}

export interface FailedSync {
  failedAt: Date;
  error: string | null;
}

export interface Attention {
  marks: MarkCounts;
  drafts: UnsavedDraft[];
  failedBuilds: FailedBuild[];
  comments: OpenComments[];
  expiringShares: ExpiringShare[];
  imports: PendingImport[];
  zoteroSync: FailedSync | null;
}

/** True when the dashboard has nothing to report. */
export function nothingNeedsAttention(attention: Attention): boolean {
  return (
    attention.marks['source-needed'] === 0 &&
    attention.marks['come-back'] === 0 &&
    attention.marks['re-edit'] === 0 &&
    attention.drafts.length === 0 &&
    attention.failedBuilds.length === 0 &&
    attention.comments.length === 0 &&
    attention.expiringShares.length === 0 &&
    attention.imports.length === 0 &&
    attention.zoteroSync === null
  );
}

type Db = Pool | PoolConnection;

/**
 * Essays with a working copy. `updateEssay` deletes the copy in the save that
 * makes it a revision, so a row here is typing that has not been saved.
 */
async function listUnsavedDrafts(db: Db, viewer: Viewer): Promise<UnsavedDraft[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { id: number; title: string; updated_at: Date }>(
    db,
    `SELECT ci.id, ci.title, d.updated_at
       FROM essay_draft d
       JOIN content_item ci ON ci.id = d.content_item_id
      WHERE ${visible.sql}
      ORDER BY d.updated_at DESC, ci.id
      ${limitOffsetClause(ATTENTION_LIST_LIMIT)}`,
    visible.params,
  );
  return rows.map((row) => ({
    essayId: Number(row.id),
    title: row.title,
    updatedAt: row.updated_at,
  }));
}

/**
 * Manuscripts whose newest build failed. An older failure that a later
 * compile has put right is history, not something to do.
 */
async function listFailedBuilds(db: Db, viewer: Viewer): Promise<FailedBuild[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<
    RowDataPacket & { manuscript_id: number; title: string; build_id: number; at: Date }
  >(
    db,
    `SELECT ci.id AS manuscript_id, ci.title, b.id AS build_id,
            COALESCE(b.finished_at, b.created_at) AS at
       FROM manuscript_build b
       JOIN content_item ci ON ci.id = b.manuscript_item_id
      WHERE b.state = 'failed'
        AND NOT EXISTS (
              SELECT 1 FROM manuscript_build later
               WHERE later.manuscript_item_id = b.manuscript_item_id
                 AND later.id > b.id)
        AND ${visible.sql}
      ORDER BY at DESC, b.id DESC
      ${limitOffsetClause(ATTENTION_LIST_LIMIT)}`,
    visible.params,
  );
  return rows.map((row) => ({
    manuscriptId: Number(row.manuscript_id),
    title: row.title,
    buildId: Number(row.build_id),
    failedAt: row.at,
  }));
}

/** Essays with reviewer comments nobody has marked resolved. */
async function listOpenComments(db: Db, viewer: Viewer): Promise<OpenComments[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket & { id: number; title: string; open: number }>(
    db,
    `SELECT ci.id, ci.title, COUNT(*) AS open
       FROM essay_share_comment c
       JOIN content_item ci ON ci.id = c.content_item_id
      WHERE c.resolved_at IS NULL
        AND ${visible.sql}
      GROUP BY ci.id, ci.title
      ORDER BY MAX(c.created_at) DESC, ci.id
      ${limitOffsetClause(ATTENTION_LIST_LIMIT)}`,
    visible.params,
  );
  return rows.map((row) => ({
    essayId: Number(row.id),
    title: row.title,
    open: Number(row.open),
  }));
}

/**
 * Live share links that stop working within the warning window. One already
 * expired or revoked is not listed: there is nothing left to do about it
 * before it happens.
 */
async function listExpiringShares(db: Db, viewer: Viewer, now: Date): Promise<ExpiringShare[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const until = new Date(now.getTime() + SHARE_EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000);
  const rows = await queryRows<
    RowDataPacket & { id: number; title: string; label: string | null; expires_at: Date }
  >(
    db,
    `SELECT ci.id, ci.title, s.label, s.expires_at
       FROM essay_share s
       JOIN content_item ci ON ci.id = s.content_item_id
      WHERE s.revoked_at IS NULL
        AND s.expires_at > ?
        AND s.expires_at <= ?
        AND ${visible.sql}
      ORDER BY s.expires_at, s.id
      ${limitOffsetClause(ATTENTION_LIST_LIMIT)}`,
    [now, until, ...visible.params],
  );
  return rows.map((row) => ({
    essayId: Number(row.id),
    title: row.title,
    label: row.label,
    expiresAt: row.expires_at,
  }));
}

/**
 * Word imports waiting on the operator: read and ready to confirm, or failed
 * and waiting to be thrown away. An import names no item until it is
 * confirmed, so there is nothing for a visibility filter to apply to.
 */
async function listPendingImports(db: Db): Promise<PendingImport[]> {
  const rows = await queryRows<
    RowDataPacket & { id: number; original_filename: string; state: 'ready' | 'failed' }
  >(
    db,
    `SELECT id, original_filename, state
       FROM word_import
      WHERE state IN ('ready', 'failed')
      ORDER BY updated_at DESC, id DESC
      ${limitOffsetClause(ATTENTION_LIST_LIMIT)}`,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    filename: row.original_filename,
    state: row.state,
  }));
}

/**
 * The newest finished Zotero sync, when it failed. A failure that a later
 * sync has put right is not reported. The worker records why in
 * `last_error`, which the page shows to the administrator only.
 */
async function findFailedZoteroSync(db: Db): Promise<FailedSync | null> {
  const rows = await queryRows<
    RowDataPacket & { state: string; updated_at: Date; last_error: string | null }
  >(
    db,
    `SELECT state, updated_at, last_error
       FROM job
      WHERE kind = 'zotero.sync' AND state IN ('succeeded', 'failed')
      ORDER BY updated_at DESC, id DESC
      ${limitOffsetClause(1)}`,
  );
  const latest = rows[0];
  if (latest === undefined || latest.state !== 'failed') return null;
  return { failedAt: latest.updated_at, error: latest.last_error };
}

/** Everything the dashboard reports, read for one viewer at one moment. */
export async function readAttention(
  db: Db,
  viewer: Viewer,
  now: Date = new Date(),
): Promise<Attention> {
  const [marks, drafts, failedBuilds, comments, expiringShares, imports, zoteroSync] =
    await Promise.all([
      countOpenMarks(db, viewer),
      listUnsavedDrafts(db, viewer),
      listFailedBuilds(db, viewer),
      listOpenComments(db, viewer),
      listExpiringShares(db, viewer, now),
      listPendingImports(db),
      findFailedZoteroSync(db),
    ]);
  return { marks, drafts, failedBuilds, comments, expiringShares, imports, zoteroSync };
}
