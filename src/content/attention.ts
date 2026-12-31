/**
 * What the dashboard's "Waiting for you" list says that `dashboard.ts` does
 * not: a manuscript whose newest build failed, a share link about to stop
 * working, and a Zotero sync that failed. Nothing here writes, and nothing
 * here is a new record of anything -- each is a view of rows the pages it
 * links to already show.
 *
 * The page is behind the admin guard, but every read still takes a `Viewer`
 * and applies `visibilityFilter` to the item it names, so this file holds no
 * second answer to "may this viewer see this?". For an administrator the
 * filter is a true predicate and changes nothing.
 */

import type { RowDataPacket } from 'mysql2/promise';
import { limitOffsetClause, queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { visibilityFilter, type Viewer } from './visibility.js';

/** How far ahead a share link counts as about to expire. */
export const SHARE_EXPIRY_WARNING_DAYS = 7;

/** How many rows one list shows before it says how many more there are. */
export const ATTENTION_LIST_LIMIT = 10;

export interface FailedBuild {
  manuscriptId: number;
  title: string;
  buildId: number;
  failedAt: Date;
}

export interface ExpiringShare {
  essayId: number;
  title: string;
  label: string | null;
  expiresAt: Date;
}

export interface FailedSync {
  failedAt: Date;
  error: string | null;
}

export interface Attention {
  failedBuilds: FailedBuild[];
  expiringShares: ExpiringShare[];
  zoteroSync: FailedSync | null;
}

type Db = Pool | PoolConnection;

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
  const [failedBuilds, expiringShares, zoteroSync] = await Promise.all([
    listFailedBuilds(db, viewer),
    listExpiringShares(db, viewer, now),
    findFailedZoteroSync(db),
  ]);
  return { failedBuilds, expiringShares, zoteroSync };
}
