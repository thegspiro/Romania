/**
 * Who reported to whom, and when, read from the government records.
 *
 * A cable says who sent it and to whom. Counted across a collection, those two
 * fields show where information about Romania was flowing: how often the
 * embassy in Bucharest wrote to Washington in the week before 16 December,
 * when a channel went quiet, when the Moscow embassy started being copied.
 * That is a question about what the government knew and when, which is the
 * other half of any claim about what it did.
 *
 * Three decisions:
 *
 *   - **The parties stay as printed.** `from_party` and `to_party` are not
 *     rewritten. A spelling is folded (`normaliseParty`) and, if the operator
 *     has said which organization it means, grouped under it through
 *     `record_party_alias`. Unmapped spellings are grouped by their folded
 *     form, which already merges "AmEmbassy  Bucharest" with "AMEMBASSY
 *     BUCHAREST".
 *   - **Several recipients are split on `;` and line breaks only.** A comma is
 *     part of too many agency names ("Department of State, Bureau of
 *     Intelligence and Research") to split on.
 *   - **A document is dated to the precision its CSL record gives**, and
 *     placed against a cutoff with the same rule the connection finder uses: a
 *     cable dated only "December 1989" is neither before nor after 16
 *     December.
 *
 * Every read applies `visibilityFilter`: to the source, and to the
 * organization a spelling is grouped under. The page is an administrator's,
 * but the reads are written so that would not have to change.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { visibilityFilter, type Viewer } from './visibility.js';
import { referenceHref } from './references.js';
import { parseStoredCslItem } from '../citations/csl.js';
import { latestReading, timingOf, type StepTiming } from './connections.js';

/** Longest spelling the alias table holds. */
export const MAX_SPELLING = 255;

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** Upper case, single spaces, trimmed: the form a spelling is grouped by. */
export function normaliseParty(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().toUpperCase().slice(0, MAX_SPELLING);
}

/** The parties named in one field, in the order printed, each folded. */
export function splitParties(raw: string | null): string[] {
  if (raw === null) return [];
  const seen = new Set<string>();
  for (const part of raw.split(/[;\n\r]+/)) {
    const folded = normaliseParty(part);
    if (folded !== '') seen.add(folded);
  }
  return [...seen];
}

export type DocumentPrecision = 'day' | 'month' | 'year';

export interface ReportingDocument {
  id: number;
  title: string;
  href: string;
  editHref: string;
  /** 'YYYY-MM-DD', the earliest reading of the date; null when undated. */
  date: string | null;
  precision: DocumentPrecision | null;
  /** The date as prose, to the precision recorded: "17 December 1989", "1989". */
  dateLabel: string | null;
  /** As printed, for the listing. */
  fromParty: string | null;
  toParty: string | null;
  cableNumber: string | null;
  classification: string | null;
  senders: string[];
  recipients: string[];
}

export interface PartyAlias {
  spelling: string;
  organization: { id: number; title: string; href: string };
}

/** The date in a CSL record, at the precision it was entered. */
export function cslDocumentDate(csl: unknown): {
  date: string | null;
  precision: DocumentPrecision | null;
} {
  let parts: readonly unknown[] | undefined;
  try {
    parts = parseStoredCslItem(csl).issued?.['date-parts']?.[0];
  } catch {
    // A record the CSL model cannot read is undated here, not a broken page.
    return { date: null, precision: null };
  }
  const year = Number(parts?.[0]);
  if (!Number.isInteger(year) || year < 1 || year > 9999) return { date: null, precision: null };
  const month = Number(parts?.[1]);
  const day = Number(parts?.[2]);
  const pad = (value: number, width: number): string => String(value).padStart(width, '0');
  if (Number.isInteger(month) && month >= 1 && month <= 12) {
    if (Number.isInteger(day) && day >= 1 && day <= 31) {
      return { date: `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`, precision: 'day' };
    }
    return { date: `${pad(year, 4)}-${pad(month, 2)}-01`, precision: 'month' };
  }
  return { date: `${pad(year, 4)}-01-01`, precision: 'year' };
}

/** A document's date as prose, claiming no more than was recorded. */
export function documentDateLabel(
  date: string | null,
  precision: DocumentPrecision | null,
): string | null {
  if (date === null || precision === null) return null;
  const year = date.slice(0, 4);
  const month = MONTHS[Number(date.slice(5, 7)) - 1] ?? '';
  if (precision === 'year') return year;
  if (precision === 'month') return `${month} ${year}`;
  return `${Number(date.slice(8, 10))} ${month} ${year}`;
}

interface RecordRow extends RowDataPacket {
  id: number;
  slug: string;
  title: string;
  csl_json: unknown;
  from_party: string | null;
  to_party: string | null;
  cable_number: string | null;
  original_classification: string | null;
}

/** Every government record with a sender or a recipient the viewer may see. */
export async function listReportingDocuments(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<ReportingDocument[]> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RecordRow>(
    db,
    `SELECT ci.id, ci.slug, ci.title, sd.csl_json,
            gr.from_party, gr.to_party, gr.cable_number, gr.original_classification
       FROM content_item ci
       JOIN source_detail sd ON sd.content_item_id = ci.id
       JOIN source_government_record gr ON gr.content_item_id = ci.id
      WHERE ci.kind = 'source'
        AND (gr.from_party IS NOT NULL OR gr.to_party IS NOT NULL)
        AND ${visible.sql}
      ORDER BY ci.id`,
    visible.params,
  );

  return rows.map((row) => {
    const { date, precision } = cslDocumentDate(row.csl_json);
    return {
      id: Number(row.id),
      title: String(row.title),
      href: referenceHref('source', String(row.slug)),
      editHref: `/admin/sources/${String(row.id)}/edit`,
      date,
      precision,
      dateLabel: documentDateLabel(date, precision),
      fromParty: row.from_party,
      toParty: row.to_party,
      cableNumber: row.cable_number,
      classification: row.original_classification,
      senders: splitParties(row.from_party),
      recipients: splitParties(row.to_party),
    };
  });
}

/** Which organization each spelling means, for the organizations visible. */
export async function listPartyAliases(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<PartyAlias[]> {
  const visible = visibilityFilter(viewer, 'org');
  const rows = await queryRows<
    RowDataPacket & { spelling: string; id: number; slug: string; title: string }
  >(
    db,
    `SELECT a.spelling, org.id, org.slug, org.title
       FROM record_party_alias a
       JOIN content_item org ON org.id = a.organization_item_id
      WHERE org.kind = 'organization' AND ${visible.sql}
      ORDER BY org.title, a.spelling`,
    visible.params,
  );
  return rows.map((row) => ({
    spelling: String(row.spelling),
    organization: {
      id: Number(row.id),
      title: String(row.title),
      href: referenceHref('organization', String(row.slug)),
    },
  }));
}

/**
 * Says that a spelling means an organization, replacing what it meant before.
 *
 * Returns false when the id is not an organization. Administrator only, which
 * the route's guard enforces; the organization is not filtered, because an
 * operator grouping cables under a private organization is the usual case.
 */
export async function setPartyAlias(
  db: Pool | PoolConnection,
  spelling: string,
  organizationId: number,
): Promise<boolean> {
  const folded = normaliseParty(spelling);
  if (folded === '' || !Number.isSafeInteger(organizationId) || organizationId <= 0) return false;
  const found = await queryRows<RowDataPacket & { id: number }>(
    db,
    `SELECT id FROM content_item WHERE id = ? AND kind = 'organization'`,
    [organizationId],
  );
  if (found.length === 0) return false;
  await execute(
    db,
    `INSERT INTO record_party_alias (spelling, organization_item_id) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE organization_item_id = VALUES(organization_item_id)`,
    [folded, organizationId],
  );
  return true;
}

export async function removePartyAlias(db: Pool | PoolConnection, spelling: string): Promise<void> {
  await execute(db, 'DELETE FROM record_party_alias WHERE spelling = ?', [
    normaliseParty(spelling),
  ]);
}

// --- The flows ----------------------------------------------------------------

export interface Party {
  /** `org:<id>` for an organization, `text:<SPELLING>` otherwise. */
  key: string;
  label: string;
  href: string | null;
}

export interface Channel {
  key: string;
  from: Party;
  to: Party;
  documents: number;
  first: string | null;
  last: string | null;
  /** Null without a cutoff. */
  timing: Record<StepTiming, number> | null;
}

export interface Bucket {
  /** 'YYYY-MM-DD' for a day, 'YYYY-MM' for a month. */
  key: string;
  label: string;
  count: number;
}

export interface ReportingFilters {
  /** Inclusive ISO days. A document must certainly fall inside to be counted. */
  from?: string | null;
  to?: string | null;
  cutoff?: string | null;
  /** A channel key to list the documents of. */
  channel?: string | null;
}

export interface ReportingFlows {
  channels: Channel[];
  /** Documents in range, for the chosen channel, or every one. */
  documents: ReportingDocument[];
  selected: Channel | null;
  buckets: Bucket[];
  bucketUnit: 'day' | 'month';
  /** Documents in range not placed in a bucket because their date is coarser. */
  unbucketed: number;
  /** Spellings no alias groups, with how many documents print them. */
  unmapped: { spelling: string; documents: number }[];
  /** Documents left out because the range was set and their date is unknown. */
  undatedLeftOut: number;
  total: number;
}

/** Days a per-day chart may cover; past this it counts by month. */
const MAX_DAYS = 120;
const MAX_MONTHS = 360;

function partyFor(spelling: string, aliases: Map<string, PartyAlias>): Party {
  const alias = aliases.get(spelling);
  return alias === undefined
    ? { key: `text:${spelling}`, label: spelling, href: null }
    : {
        key: `org:${alias.organization.id}`,
        label: alias.organization.title,
        href: alias.organization.href,
      };
}

function inRange(document: ReportingDocument, from: string | null, to: string | null): boolean {
  if (from === null && to === null) return true;
  if (document.date === null || document.precision === null) return false;
  const latest = latestReading(document.date, document.precision);
  // Certainly inside: an imprecise date that straddles a boundary is left out
  // rather than counted where it may not belong.
  if (from !== null && document.date < from) return false;
  if (to !== null && latest > to) return false;
  return true;
}

function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dayLabel(iso: string): string {
  return `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1] ?? ''}`;
}

function monthLabel(key: string): string {
  return `${MONTHS[Number(key.slice(5, 7)) - 1] ?? ''} ${key.slice(0, 4)}`;
}

/** Groups documents into channels and counts them over time. Pure. */
export function buildReportingFlows(
  all: readonly ReportingDocument[],
  aliasList: readonly PartyAlias[],
  filters: ReportingFilters = {},
): ReportingFlows {
  const from = filters.from ?? null;
  const to = filters.to ?? null;
  const cutoff = filters.cutoff ?? null;
  const aliases = new Map(aliasList.map((alias) => [alias.spelling, alias]));

  const documents = all.filter((document) => inRange(document, from, to));
  const undatedLeftOut =
    from === null && to === null ? 0 : all.filter((document) => document.date === null).length;

  const channels = new Map<string, Channel & { ids: Set<number> }>();
  const channelDocs = new Map<string, ReportingDocument[]>();
  const unmapped = new Map<string, Set<number>>();

  for (const document of documents) {
    for (const spelling of [...document.senders, ...document.recipients]) {
      if (!aliases.has(spelling)) {
        const ids = unmapped.get(spelling) ?? new Set<number>();
        ids.add(document.id);
        unmapped.set(spelling, ids);
      }
    }
    // A document with no sender or no recipient still belongs to a channel,
    // from or to "not recorded", so it is not silently dropped from the count.
    const senders = document.senders.length > 0 ? document.senders : [''];
    const recipients = document.recipients.length > 0 ? document.recipients : [''];
    for (const sender of senders) {
      for (const recipient of recipients) {
        const fromParty =
          sender === ''
            ? { key: 'none', label: 'Sender not recorded', href: null }
            : partyFor(sender, aliases);
        const toParty =
          recipient === ''
            ? { key: 'none', label: 'Recipient not recorded', href: null }
            : partyFor(recipient, aliases);
        const key = `${fromParty.key}|${toParty.key}`;
        const channel = channels.get(key) ?? {
          key,
          from: fromParty,
          to: toParty,
          documents: 0,
          first: null,
          last: null,
          timing: cutoff === null ? null : { before: 0, after: 0, uncertain: 0, undated: 0 },
          ids: new Set<number>(),
        };
        // Two spellings of one embassy on one cable are one document.
        if (channel.ids.has(document.id)) continue;
        channel.ids.add(document.id);
        channel.documents += 1;
        if (document.date !== null) {
          if (channel.first === null || document.date < channel.first)
            channel.first = document.date;
          if (channel.last === null || document.date > channel.last) channel.last = document.date;
        }
        if (channel.timing !== null && cutoff !== null) {
          const timing =
            document.date === null || document.precision === null
              ? 'undated'
              : timingOf(document.date, null, document.precision, cutoff);
          channel.timing[timing] += 1;
        }
        channels.set(key, channel);
        const list = channelDocs.get(key) ?? [];
        list.push(document);
        channelDocs.set(key, list);
      }
    }
  }

  const ordered = [...channels.values()]
    .map(({ ids: _ids, ...channel }) => channel)
    .sort(
      (a, b) =>
        b.documents - a.documents ||
        (a.from.label < b.from.label ? -1 : a.from.label > b.from.label ? 1 : 0) ||
        (a.to.label < b.to.label ? -1 : a.to.label > b.to.label ? 1 : 0),
    );

  const selected =
    filters.channel === undefined || filters.channel === null
      ? null
      : (ordered.find((channel) => channel.key === filters.channel) ?? null);
  const listed = (selected === null ? documents : (channelDocs.get(selected.key) ?? [])).slice();
  listed.sort((a, b) => {
    if (a.date === b.date) return a.id - b.id;
    if (a.date === null) return 1;
    if (b.date === null) return -1;
    return a.date < b.date ? -1 : 1;
  });

  const { buckets, unit, unbucketed } = bucketsFor(listed, from, to);

  return {
    channels: ordered,
    documents: listed,
    selected,
    buckets,
    bucketUnit: unit,
    unbucketed,
    unmapped: [...unmapped.entries()]
      .map(([spelling, ids]) => ({ spelling, documents: ids.size }))
      .sort((a, b) => b.documents - a.documents || (a.spelling < b.spelling ? -1 : 1)),
    undatedLeftOut,
    total: documents.length,
  };
}

/** Counts per day across a short range, or per month across a long one. */
function bucketsFor(
  documents: readonly ReportingDocument[],
  from: string | null,
  to: string | null,
): { buckets: Bucket[]; unit: 'day' | 'month'; unbucketed: number } {
  const dated = documents.filter(
    (document): document is ReportingDocument & { date: string; precision: DocumentPrecision } =>
      document.date !== null && document.precision !== null,
  );
  if (dated.length === 0) return { buckets: [], unit: 'month', unbucketed: 0 };

  const start = from ?? dated.reduce((min, d) => (d.date < min ? d.date : min), dated[0]!.date);
  const end =
    to ??
    dated.reduce((max, d) => {
      const latest = latestReading(d.date, d.precision);
      return latest > max ? latest : max;
    }, dated[0]!.date);

  const spanDays = Math.round(
    (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000,
  );

  if (spanDays >= 0 && spanDays < MAX_DAYS) {
    const counts = new Map<string, number>();
    let unbucketed = 0;
    for (const document of dated) {
      if (document.precision === 'day') {
        counts.set(document.date, (counts.get(document.date) ?? 0) + 1);
      } else {
        unbucketed += 1;
      }
    }
    const buckets: Bucket[] = [];
    for (let day = start; day <= end; day = addDays(day, 1)) {
      buckets.push({ key: day, label: dayLabel(day), count: counts.get(day) ?? 0 });
    }
    return { buckets, unit: 'day', unbucketed };
  }

  const counts = new Map<string, number>();
  let unbucketed = 0;
  for (const document of dated) {
    if (document.precision === 'year') {
      unbucketed += 1;
      continue;
    }
    const key = document.date.slice(0, 7);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const buckets: Bucket[] = [];
  let year = Number(start.slice(0, 4));
  let month = Number(start.slice(5, 7));
  const last = end.slice(0, 7);
  for (let index = 0; index < MAX_MONTHS; index += 1) {
    const key = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
    if (key > last) break;
    buckets.push({ key, label: monthLabel(key), count: counts.get(key) ?? 0 });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return { buckets, unit: 'month', unbucketed };
}
