/**
 * Appendices that start from the records.
 *
 * Each is a draft the author edits from there: a private piece of ordinary
 * text, placed in the outline as an appendix. It does not follow the records
 * afterwards. A chronology that should is a timeline block, which already
 * exists; this is for the ones that end up in the author's own words.
 *
 * Names are written as references, so the piece links back from each person's
 * page and a compiled document withholds what its reader may not see, exactly
 * as it does for a chapter.
 */
import { randomBytes } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { queryRows, withTransaction, type Pool, type PoolConnection } from '../db/pool.js';
import { createEssayIn } from './essays.js';
import { addSectionIn } from './manuscripts.js';
import { resolveTargets } from './mentions.js';
import { findEventFootnotes } from './render-context.js';
import { parseReferences } from './references.js';
import { listTimeline } from './timeline.js';
import { ANONYMOUS, canView, visibilityFilter, type Viewer } from './visibility.js';
import { MAX_MARK_NOTE, saveMarkNote } from './writing-marks.js';

export const APPENDIX_STARTS = ['chronology', 'people', 'organizations'] as const;
export type AppendixStart = (typeof APPENDIX_STARTS)[number];

export function isAppendixStart(value: unknown): value is AppendixStart {
  return typeof value === 'string' && (APPENDIX_STARTS as readonly string[]).includes(value);
}

const TITLES: Readonly<Record<AppendixStart, string>> = Object.freeze({
  chronology: 'Chronology',
  people: 'Key Figures',
  organizations: 'Acronyms and Organizations',
});

/** A title inside a reference, where a bracket or a bar would end it. */
function reference(kind: string, slug: string, title: string): string {
  return /[[\]|\n]/.test(title) ? `[[${kind}:${slug}]]` : `[[${kind}:${slug}|${title}]]`;
}

async function chronology(db: Pool | PoolConnection, viewer: Viewer): Promise<string[]> {
  const lines: string[] = [];
  for (;;) {
    const page = await listTimeline(db, viewer, { limit: 200, offset: lines.length });
    const footnotes = await findEventFootnotes(
      db,
      page.items.map((entry) => entry.id),
      viewer,
    );
    for (const entry of page.items) {
      const place =
        entry.place === null
          ? ''
          : `, ${reference('place', entry.place.href.split('/').pop()!, entry.place.title)}`;
      const summary = entry.summary === null ? '' : `. ${oneLine(entry.summary)}`;
      lines.push(
        `- **${entry.dateLabel}**: ${reference('event', entry.slug, entry.title)}${place}${summary}${footnotes.get(entry.id) ?? ''}`,
      );
    }
    if (page.items.length === 0 || lines.length >= page.total) return lines;
  }
}

async function agents(
  db: Pool | PoolConnection,
  kind: 'person' | 'organization',
  viewer: Viewer,
): Promise<string[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.slug, ci.title, ci.summary, d.alternate_names, d.birth_date, d.death_date,
            d.founded_date, d.dissolved_date, d.occupation
       FROM content_item ci
       LEFT JOIN agent_detail d ON d.content_item_id = ci.id
      WHERE ci.kind = ? AND ${visible.sql}
      ORDER BY COALESCE(d.family_name, ci.title), ci.title, ci.id`,
    [kind, ...visible.params],
  );
  return rows.map((row) => {
    const from = (row.birth_date ?? row.founded_date) as string | null;
    const until = (row.death_date ?? row.dissolved_date) as string | null;
    const dates = from || until ? ` (${from ?? '?'}–${until ?? ''})` : '';
    // An acronym is entered as another name.
    const others =
      kind === 'organization' && row.alternate_names
        ? `, ${String(row.alternate_names)
            .split('\n')
            .map(oneLine)
            .filter((name) => name !== '')
            .join(', ')}`
        : '';
    const about = [row.occupation, row.summary]
      .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      .map(oneLine)
      .join('. ');
    return `- **${reference(kind, String(row.slug), String(row.title))}**${others}${dates}${about === '' ? '' : `: ${about}`}`;
  });
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The names in these lines whose records no visitor may see. */
async function privateNames(db: Pool | PoolConnection, markdown: string): Promise<string[]> {
  // A private source stays withheld in a published piece, so citing it is safe.
  const named = parseReferences(markdown).filter((reference) => reference.kind !== 'cite');
  const targets = await resolveTargets(db, named);
  return [...targets.values()]
    .filter((target) => !canView(ANONYMOUS, target.visibility))
    .map((target) => target.title);
}

/**
 * What the private note on a new appendix says.
 *
 * A reference withholds itself, but the dates and summaries beside it are the
 * author's own words from here on, and nothing would hold those back.
 */
function warning(names: readonly string[]): string {
  const note =
    'Before you publish this appendix: it writes out what the records say about people, ' +
    `events or places that are still private (${names.length}). Publishing it publishes that. ` +
    `They are: ${names.join('; ')}`;
  return note.length > MAX_MARK_NOTE ? `${note.slice(0, MAX_MARK_NOTE - 1)}\u2026` : note;
}

export type AppendixOutcome = { ok: true; essayId: number } | { ok: false; reason: 'no_records' };

/** Creates the piece, private, and adds it to the end of the outline. */
export async function startAppendix(
  pool: Pool,
  manuscriptId: number,
  start: AppendixStart,
  viewer: Viewer,
): Promise<AppendixOutcome> {
  return withTransaction(pool, async (connection) => {
    const lines =
      start === 'chronology'
        ? await chronology(connection, viewer)
        : await agents(connection, start === 'people' ? 'person' : 'organization', viewer);
    if (lines.length === 0) return { ok: false, reason: 'no_records' };

    const names = await privateNames(connection, lines.join('\n'));
    const code = randomBytes(5).toString('hex');
    if (names.length > 0) lines[0] += ` [[come-back:${code}]]`;

    const essay = await createEssayIn(connection, {
      title: TITLES[start],
      titleOriginal: '',
      language: '',
      summary: '',
      visibility: 'private',
      noindex: false,
      bodyMarkdown: lines.join('\n'),
      status: 'draft',
    });
    if (names.length > 0) await saveMarkNote(connection, essay.id, code, warning(names));
    await addSectionIn(connection, manuscriptId, essay.id, { depth: 0, role: 'appendix' });
    return { ok: true, essayId: essay.id };
  });
}
