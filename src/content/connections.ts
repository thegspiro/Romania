/**
 * How two chosen items are connected: the shortest routes between them, each
 * step with its date and the kind of evidence behind it.
 *
 * The network view answers "what is around this item?". This answers the
 * question a researcher brings to it with a suspicion already in hand -- "is
 * there anything between this officer and that Front leader, and since when?"
 * -- and it is written so that the answer cannot be read as stronger than the
 * record is:
 *
 *   - **Every step says what it rests on.** A recorded relationship is a claim
 *     the operator made; a mention is only a trace of where some prose goes.
 *     A step is drawn from the same two relations the graph draws, and routes
 *     that lean on mentions rank below routes that do not.
 *   - **Every step says when, to the precision recorded.** Given a cutoff, a
 *     step is `before` only when the record says it had begun by then even at
 *     the latest reading of an imprecise date. "1989" against 16 December 1989
 *     is `uncertain`, not `before`: a year does not vouch for its month.
 *   - **A piece of writing is never a step in the middle.** Two people named in
 *     one chapter are joined by the author's own prose, which is not evidence
 *     about them. Writing may be an end someone asks about, never a waypoint.
 *
 * **Nothing here decides visibility.** Every hop goes through `neighboursOf`,
 * the same query the graph walks, which filters the edge and both of its ends
 * for the viewer. A private item is therefore never traversed *through*: a
 * route that exists only by way of one is simply not found, with no gap where
 * it was. The one other read here, the dates of events on a route, applies the
 * filter again rather than trusting that the ids arrived filtered.
 *
 * The search is breadth-first from both ends with a hard step limit and a hard
 * budget of items visited. A research corpus is densely connected, and an
 * unbounded search between two well-connected people would read most of it.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { visibilityFilter, type Viewer } from './visibility.js';
import { referenceHref } from './references.js';
import { neighboursOf, type NeighbourRow } from './graph.js';
import {
  columnToIsoDate,
  edgeLabel,
  formatPeriod,
  isPeriodPrecision,
  type PeriodPrecision,
} from './relationships.js';
import { formatEventDate, type DatePrecision, type EventDates } from './timeline.js';

/** Steps allowed in a route. Six is far past anything a reader can follow. */
export const MAX_STEPS = 6;
/** Items the search may visit, from both ends together, before it stops. */
const MAX_VISITED = 4000;
/** Ids per neighbour query, so a wide layer cannot produce an enormous IN list. */
const BATCH = 400;
/** Routes listed; more are counted and the page says so. */
export const MAX_ROUTES = 12;
/** Routes enumerated before ranking. Bounded so a dense pair cannot explode. */
const ENUMERATION_LIMIT = 400;

/** Kinds that may end a route but never stand in the middle of one. */
const ENDPOINT_ONLY_KINDS: ReadonlySet<string> = new Set(['essay']);

export interface ConnectionEnd {
  id: number;
  kind: string;
  slug: string;
  title: string;
  href: string;
}

/** Where a step sits against the cutoff, read at the precision recorded. */
export type StepTiming = 'before' | 'after' | 'uncertain' | 'undated';

/** One recorded relationship or mention that joins the two ends of a step. */
export interface StepEvidence {
  relation: 'asserted' | 'mentioned';
  /** Both ends named, in the direction it was recorded. */
  from: ConnectionEnd;
  to: ConnectionEnd;
  /** "Member of", or the office when one was recorded, with its period. */
  display: string;
  /** The period or the event's date as prose, or null when nothing is dated. */
  date: string | null;
  /** True when the date is the event's, because the edge itself has none. */
  dateFromEvent: boolean;
  /** Null when no cutoff was given. */
  timing: StepTiming | null;
}

export interface RouteStep {
  evidence: StepEvidence[];
  /** True when at least one recorded relationship joins the pair. */
  recorded: boolean;
  /** The best timing any of the evidence supports; null without a cutoff. */
  timing: StepTiming | null;
}

export interface FoundRoute {
  /** The items in order, from the first end to the second. */
  items: ConnectionEnd[];
  steps: RouteStep[];
  /** Steps resting on mentions alone. */
  mentionOnly: number;
  /** Per-timing counts of the steps; null without a cutoff. */
  timing: Record<StepTiming, number> | null;
}

export interface ConnectionResult {
  from: ConnectionEnd;
  to: ConnectionEnd;
  /** Steps in the shortest route, or null when none was found. */
  length: number | null;
  routes: FoundRoute[];
  /** Further routes of the same length that are not listed. */
  moreRoutes: number;
  /** True when the budget stopped the search before it had looked everywhere. */
  truncated: boolean;
  recordedOnly: boolean;
  /** 'YYYY-MM-DD', or null. */
  cutoff: string | null;
}

export interface ConnectionOptions {
  /** Walk recorded relationships only, leaving mentions out. */
  recordedOnly?: boolean;
  /** Classify each step as before or after this ISO date. */
  cutoff?: string | null;
  maxSteps?: number;
}

// --- Finding an end ----------------------------------------------------------

/** The kinds a route may start or end at. */
export const CONNECTION_KINDS = [
  'person',
  'organization',
  'place',
  'event',
  'artifact',
  'essay',
] as const;

/** `person:ion-iliescu` -- the vocabulary the reference picker writes. */
export function parseItemReference(value: unknown): { kind: string; slug: string } | null {
  if (typeof value !== 'string') return null;
  const match = /^([a-z]+):([a-z0-9-]{1,190})$/.exec(value.trim());
  if (match === null) return null;
  const [, kind, slug] = match;
  if (kind === undefined || slug === undefined) return null;
  if (!(CONNECTION_KINDS as readonly string[]).includes(kind)) return null;
  return { kind, slug };
}

/** One item by kind and slug, if the viewer may see it. */
export async function findConnectionEnd(
  db: Pool | PoolConnection,
  reference: { kind: string; slug: string },
  viewer: Viewer,
): Promise<ConnectionEnd | null> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<
    RowDataPacket & { id: number; kind: string; slug: string; title: string }
  >(
    db,
    `SELECT ci.id, ci.kind, ci.slug, ci.title
       FROM content_item ci
      WHERE ci.kind = ? AND ci.slug = ? AND ${visible.sql}
      LIMIT 1`,
    [reference.kind, reference.slug, ...visible.params],
  );
  const row = rows[0];
  return row === undefined ? null : toEnd(row);
}

function toEnd(row: { id: number; kind: string; slug: string; title: string }): ConnectionEnd {
  return {
    id: Number(row.id),
    kind: String(row.kind),
    slug: String(row.slug),
    title: String(row.title),
    href: referenceHref(String(row.kind), String(row.slug)),
  };
}

// --- Dates against a cutoff -------------------------------------------------

/** The last day a date recorded at this precision could mean. */
export function latestReading(iso: string, precision: DatePrecision | PeriodPrecision): string {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const pad = (value: number, width: number): string => String(value).padStart(width, '0');

  switch (precision) {
    case 'day':
    case 'hour':
    case 'minute':
      return iso;
    case 'month': {
      // Day 0 of the next month is the last day of this one.
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return `${pad(year, 4)}-${pad(month, 2)}-${pad(last, 2)}`;
    }
    case 'decade':
      return `${pad(Math.floor(year / 10) * 10 + 9, 4)}-12-31`;
    // A date of unstated precision vouches for its year and nothing finer, the
    // reading `formatPeriod` and `formatEventDate` already give it.
    case 'year':
    case 'unknown':
    default:
      return `${pad(year, 4)}-12-31`;
  }
}

/**
 * Whether something that began at `start` had begun by `cutoff`.
 *
 * Dates are compared as ISO strings, which order correctly. `before` needs
 * even the latest reading of the start to fall on or before the cutoff;
 * `after` needs even the earliest to fall after it. Anything between is
 * `uncertain`, which is the honest answer for "1989" against December 1989.
 */
export function timingOf(
  start: string | null,
  end: string | null,
  precision: DatePrecision | PeriodPrecision,
  cutoff: string,
): StepTiming {
  if (start !== null) {
    if (latestReading(start, precision) <= cutoff) return 'before';
    if (start > cutoff) return 'after';
    return 'uncertain';
  }
  // Only an end recorded: it had certainly begun by then, and it is unknown
  // how much earlier.
  if (end !== null) return latestReading(end, precision) <= cutoff ? 'before' : 'uncertain';
  return 'undated';
}

const TIMING_RANK: Readonly<Record<StepTiming, number>> = Object.freeze({
  before: 0,
  uncertain: 1,
  after: 2,
  undated: 3,
});

/** A step had begun by the cutoff if any one thing joining the pair had. */
function bestTiming(timings: readonly StepTiming[]): StepTiming {
  return timings.reduce<StepTiming>(
    (best, timing) => (TIMING_RANK[timing] < TIMING_RANK[best] ? timing : best),
    'undated',
  );
}

// --- The search ---------------------------------------------------------------

interface Side {
  /** Steps from this side's end. */
  depth: Map<number, number>;
  /** Every neighbour one step nearer this side's end, for each item reached. */
  parents: Map<number, Set<number>>;
  frontier: number[];
  level: number;
}

function newSide(start: number): Side {
  return { depth: new Map([[start, 0]]), parents: new Map(), frontier: [start], level: 0 };
}

const pairKey = (a: number, b: number): string => (a < b ? `${a}:${b}` : `${b}:${a}`);

/** Deterministic across platforms, where `localeCompare` is not. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Finds the shortest routes between two items the viewer may see. */
export async function findConnections(
  db: Pool | PoolConnection,
  from: ConnectionEnd,
  to: ConnectionEnd,
  viewer: Viewer,
  options: ConnectionOptions = {},
): Promise<ConnectionResult> {
  const recordedOnly = options.recordedOnly === true;
  const cutoff = options.cutoff ?? null;
  const maxSteps = Math.min(Math.max(Math.trunc(options.maxSteps ?? MAX_STEPS), 1), MAX_STEPS);

  const empty = (truncated: boolean): ConnectionResult => ({
    from,
    to,
    length: null,
    routes: [],
    moreRoutes: 0,
    truncated,
    recordedOnly,
    cutoff,
  });
  if (from.id === to.id) return empty(false);

  const kinds = new Map<number, string>([
    [from.id, from.kind],
    [to.id, to.kind],
  ]);
  const titles = new Map<number, { kind: string; title: string }>();
  // Every row joining a pair, keyed on the pair, so the route enumeration
  // works on items and each step carries all of its evidence at once.
  const evidence = new Map<string, Map<string, NeighbourRow>>();

  const sides: [Side, Side] = [newSide(from.id), newSide(to.id)];
  let visited = 2;
  let truncated = false;
  let length: number | null = null;
  const meeting: number[] = [];

  while (length === null && sides[0].level + sides[1].level < maxSteps) {
    // Expand the narrower side: the two searches meet with far less read.
    const index = sides[0].frontier.length <= sides[1].frontier.length ? 0 : 1;
    const side = index === 0 ? sides[0] : sides[1];
    const other = index === 0 ? sides[1] : sides[0];
    if (side.frontier.length === 0) break;

    const rows: NeighbourRow[] = [];
    for (let start = 0; start < side.frontier.length; start += BATCH) {
      const batch = side.frontier.slice(start, start + BATCH);
      rows.push(
        ...(await neighboursOf(db, batch, viewer, null, recordedOnly ? 'asserted' : 'all')),
      );
    }

    const level = side.level + 1;
    const next: number[] = [];
    const near = new Set(side.frontier);

    for (const row of rows) {
      const a = Number(row.from_id);
      const b = Number(row.to_id);
      const otherId = Number(row.other_id);
      const nearId = otherId === a ? b : a;
      if (!near.has(nearId)) continue;

      titles.set(otherId, { kind: String(row.other_kind), title: String(row.other_title) });
      kinds.set(otherId, String(row.other_kind));

      // Writing ends a route; it never carries one. The far end of the search
      // is allowed through whatever its kind, because it is where we are going.
      const isEnd = otherId === (index === 0 ? to.id : from.id);
      if (!isEnd && ENDPOINT_ONLY_KINDS.has(String(row.other_kind))) continue;

      const known = side.depth.get(otherId);
      if (known !== undefined && known < level) continue;

      if (known === undefined) {
        if (visited >= MAX_VISITED) {
          truncated = true;
          continue;
        }
        side.depth.set(otherId, level);
        next.push(otherId);
        visited += 1;
      }

      const parents = side.parents.get(otherId) ?? new Set<number>();
      parents.add(nearId);
      side.parents.set(otherId, parents);

      const key = pairKey(a, b);
      const rowsForPair = evidence.get(key) ?? new Map<string, NeighbourRow>();
      // A mention has no row of its own to key on; one piece of prose naming
      // one subject is one statement however many times it does.
      const rowKey =
        row.relation === 'asserted' ? `asserted:${String(row.edge_id)}` : `mentioned:${a}:${b}`;
      if (!rowsForPair.has(rowKey)) rowsForPair.set(rowKey, row);
      evidence.set(key, rowsForPair);
    }

    side.frontier = next;
    side.level = level;

    // Every item this layer reached that the other side has also reached is a
    // place the two searches meet. Only the cheapest of them lie on a shortest
    // route, and the whole layer is read before choosing, so none is missed.
    let best = Infinity;
    for (const id of next) {
      const across = other.depth.get(id);
      if (across === undefined) continue;
      best = Math.min(best, level + across);
    }
    if (best !== Infinity) {
      length = best;
      for (const id of next) {
        const across = other.depth.get(id);
        if (across !== undefined && level + across === best) meeting.push(id);
      }
    }
  }

  if (length === null) return empty(truncated);

  // Routes from an end to a meeting item, walked back through the parents.
  // Only parents exactly one step nearer are followed, so every route is a
  // shortest one.
  function pathsTo(side: Side, id: number, limit: number): number[][] {
    const depth = side.depth.get(id);
    if (depth === undefined) return [];
    if (depth === 0) return [[id]];
    const out: number[][] = [];
    const parents = [...(side.parents.get(id) ?? [])].sort((x, y) => x - y);
    for (const parent of parents) {
      if (side.depth.get(parent) !== depth - 1) continue;
      for (const path of pathsTo(side, parent, limit - out.length)) {
        out.push([...path, id]);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  const seen = new Set<string>();
  const sequences: number[][] = [];
  for (const id of meeting.sort((x, y) => x - y)) {
    const heads = pathsTo(sides[0], id, ENUMERATION_LIMIT);
    const tails = pathsTo(sides[1], id, ENUMERATION_LIMIT);
    for (const head of heads) {
      for (const tail of tails) {
        const sequence = [...head, ...tail.slice(0, -1).reverse()];
        // A route visits each item once. A meeting at the far end itself is a
        // route straight from the first side.
        if (new Set(sequence).size !== sequence.length) continue;
        const key = sequence.join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        sequences.push(sequence);
        if (sequences.length >= ENUMERATION_LIMIT) break;
      }
      if (sequences.length >= ENUMERATION_LIMIT) break;
    }
    if (sequences.length >= ENUMERATION_LIMIT) break;
  }

  const items = await describeItems(db, sequences, from, to, titles, viewer);
  const eventDates = await datesOfEvents(
    db,
    [...items.values()].filter((item) => item.kind === 'event').map((item) => item.id),
    viewer,
  );

  const routes: FoundRoute[] = [];
  for (const sequence of sequences) {
    const route = buildRoute(sequence, items, evidence, eventDates, cutoff);
    if (route !== null) routes.push(route);
  }

  routes.sort((left, right) => {
    // A route of recorded relationships is a stronger claim than one built on
    // prose; then, against a cutoff, a route more of which is dated before it.
    if (left.mentionOnly !== right.mentionOnly) return left.mentionOnly - right.mentionOnly;
    if (left.timing !== null && right.timing !== null) {
      if (left.timing.before !== right.timing.before)
        return right.timing.before - left.timing.before;
    }
    return compareText(
      left.items.map((item) => item.title).join('\u0000'),
      right.items.map((item) => item.title).join('\u0000'),
    );
  });

  return {
    from,
    to,
    length,
    routes: routes.slice(0, MAX_ROUTES),
    moreRoutes: Math.max(0, routes.length - MAX_ROUTES),
    truncated: truncated || sequences.length >= ENUMERATION_LIMIT,
    recordedOnly,
    cutoff,
  };
}

/** Slugs for the items on the routes, read in one query with the filter. */
async function describeItems(
  db: Pool | PoolConnection,
  sequences: readonly number[][],
  from: ConnectionEnd,
  to: ConnectionEnd,
  titles: Map<number, { kind: string; title: string }>,
  viewer: Viewer,
): Promise<Map<number, ConnectionEnd>> {
  const items = new Map<number, ConnectionEnd>([
    [from.id, from],
    [to.id, to],
  ]);
  const wanted = [...new Set(sequences.flat())].filter((id) => !items.has(id) && titles.has(id));
  if (wanted.length === 0) return items;

  const visible = visibilityFilter(viewer, 'ci');
  for (let start = 0; start < wanted.length; start += BATCH) {
    const batch = wanted.slice(start, start + BATCH);
    const rows = await queryRows<
      RowDataPacket & { id: number; kind: string; slug: string; title: string }
    >(
      db,
      `SELECT ci.id, ci.kind, ci.slug, ci.title
         FROM content_item ci
        WHERE ci.id IN (${batch.map(() => '?').join(', ')}) AND ${visible.sql}`,
      [...batch, ...visible.params],
    );
    for (const row of rows) items.set(Number(row.id), toEnd(row));
  }
  return items;
}

interface EventDateRow extends RowDataPacket {
  id: number;
  start_date: unknown;
  end_date: unknown;
  start_time: string | null;
  end_time: string | null;
  start_precision: DatePrecision;
  end_precision: DatePrecision;
  is_circa: number;
}

/** When each event on a route happened, for steps whose edge is undated. */
async function datesOfEvents(
  db: Pool | PoolConnection,
  ids: readonly number[],
  viewer: Viewer,
): Promise<Map<number, EventDates>> {
  const out = new Map<number, EventDates>();
  if (ids.length === 0) return out;

  const visible = visibilityFilter(viewer, 'ci');
  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH);
    const rows = await queryRows<EventDateRow>(
      db,
      `SELECT d.content_item_id AS id, d.start_date, d.end_date, d.start_time, d.end_time,
              d.start_precision, d.end_precision, d.is_circa
         FROM event_detail d
         JOIN content_item ci ON ci.id = d.content_item_id
        WHERE d.content_item_id IN (${batch.map(() => '?').join(', ')}) AND ${visible.sql}`,
      [...batch, ...visible.params],
    );
    for (const row of rows) {
      out.set(Number(row.id), {
        startDate: columnToIsoDate(row.start_date),
        endDate: columnToIsoDate(row.end_date),
        startTime: row.start_time === null ? null : String(row.start_time),
        endTime: row.end_time === null ? null : String(row.end_time),
        startPrecision: row.start_precision,
        endPrecision: row.end_precision,
        isCirca: Number(row.is_circa) === 1,
      });
    }
  }
  return out;
}

function buildRoute(
  sequence: readonly number[],
  items: Map<number, ConnectionEnd>,
  evidence: Map<string, Map<string, NeighbourRow>>,
  eventDates: Map<number, EventDates>,
  cutoff: string | null,
): FoundRoute | null {
  const ends: ConnectionEnd[] = [];
  for (const id of sequence) {
    const item = items.get(id);
    // An item the second read did not return is not drawn, and neither is a
    // route through it.
    if (item === undefined) return null;
    ends.push(item);
  }

  const steps: RouteStep[] = [];
  for (let index = 0; index + 1 < sequence.length; index += 1) {
    const a = sequence[index]!;
    const b = sequence[index + 1]!;
    const rows = [...(evidence.get(pairKey(a, b))?.values() ?? [])];
    if (rows.length === 0) return null;

    const stepEvidence: StepEvidence[] = [];
    for (const row of rows) {
      const fromEnd = items.get(Number(row.from_id));
      const toEnd = items.get(Number(row.to_id));
      if (fromEnd === undefined || toEnd === undefined) return null;
      stepEvidence.push(describeEvidence(row, fromEnd, toEnd, eventDates, cutoff));
    }
    stepEvidence.sort((x, y) => {
      if (x.relation !== y.relation) return x.relation === 'asserted' ? -1 : 1;
      return compareText(x.display, y.display);
    });

    steps.push({
      evidence: stepEvidence,
      recorded: stepEvidence.some((item) => item.relation === 'asserted'),
      timing:
        cutoff === null ? null : bestTiming(stepEvidence.map((item) => item.timing ?? 'undated')),
    });
  }

  let timing: Record<StepTiming, number> | null = null;
  if (cutoff !== null) {
    timing = { before: 0, after: 0, uncertain: 0, undated: 0 };
    for (const step of steps) timing[step.timing ?? 'undated'] += 1;
  }

  return {
    items: ends,
    steps,
    mentionOnly: steps.filter((step) => !step.recorded).length,
    timing,
  };
}

function describeEvidence(
  row: NeighbourRow,
  from: ConnectionEnd,
  to: ConnectionEnd,
  eventDates: Map<number, EventDates>,
  cutoff: string | null,
): StepEvidence {
  if (row.relation === 'mentioned') {
    // A mention is a sentence somebody wrote, not a dated fact about either
    // end, so it is never placed in time -- not even by an event it names.
    return {
      relation: 'mentioned',
      from,
      to,
      display: 'names',
      date: null,
      dateFromEvent: false,
      timing: cutoff === null ? null : 'undated',
    };
  }

  const precision: PeriodPrecision = isPeriodPrecision(row.date_precision)
    ? row.date_precision
    : 'unknown';
  const start = columnToIsoDate(row.start_date);
  const end = columnToIsoDate(row.end_date);
  const period = formatPeriod({ startDate: start, endDate: end, precision });
  const display = edgeLabel(String(row.label), row.role_title, period);

  if (start !== null || end !== null) {
    return {
      relation: 'asserted',
      from,
      to,
      display,
      date: period,
      dateFromEvent: false,
      timing: cutoff === null ? null : timingOf(start, end, precision, cutoff),
    };
  }

  // An undated edge to an event is as old as the event: taking part in the
  // Timisoara protests began when they did.
  const event = from.kind === 'event' ? from : to.kind === 'event' ? to : null;
  const dates = event === null ? undefined : eventDates.get(event.id);
  if (dates !== undefined && (dates.startDate !== null || dates.endDate !== null)) {
    return {
      relation: 'asserted',
      from,
      to,
      display,
      date: formatEventDate(dates),
      dateFromEvent: true,
      timing:
        cutoff === null
          ? null
          : timingOf(
              dates.startDate,
              dates.endDate,
              dates.startDate !== null ? dates.startPrecision : dates.endPrecision,
              cutoff,
            ),
    };
  }

  return {
    relation: 'asserted',
    from,
    to,
    display,
    date: null,
    dateFromEvent: false,
    timing: cutoff === null ? null : 'undated',
  };
}
