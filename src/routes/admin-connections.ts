/**
 * "How are these two connected?" -- the shortest routes between two items.
 *
 * Registered inside the admin scope, so it inherits the guard there. It is an
 * administrator's research tool for now: a route between two people is a
 * reading of the corpus, and whether a visitor should be offered that reading
 * is a publishing decision nobody has made. `findConnections` still takes the
 * request's `Viewer` and walks through `neighboursOf`, so the page could move
 * out from behind the guard without a second copy of the rule.
 *
 * Both ends are typed, not picked: `person:ion-iliescu` is used as written,
 * and anything else is searched for. One match is taken; several are offered
 * as links, so the page works without JavaScript.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { searchAllEntities, type PickerResult } from '../content/entities.js';
import {
  CONNECTION_KINDS,
  findConnectionEnd,
  findConnections,
  parseItemReference,
  type ConnectionEnd,
} from '../content/connections.js';
import { isCalendarDate } from '../content/timeline.js';
import type { Pool } from '../db/pool.js';
import type { Viewer } from '../content/visibility.js';

/** Longer than any title or reference; a query string is not a document. */
const MAX_INPUT = 300;
const CANDIDATES = 8;

const KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  person: 'Person',
  organization: 'Organization',
  place: 'Place',
  event: 'Event',
  artifact: 'Artifact',
  essay: 'Writing',
});

type Resolved =
  | { state: 'empty' }
  | { state: 'found'; item: ConnectionEnd }
  | { state: 'choose'; candidates: PickerResult[] }
  | { state: 'missing' };

async function resolveEnd(pool: Pool, raw: string, viewer: Viewer): Promise<Resolved> {
  const text = raw.trim();
  if (text === '') return { state: 'empty' };

  const reference = parseItemReference(text);
  if (reference !== null) {
    const item = await findConnectionEnd(pool, reference, viewer);
    return item === null ? { state: 'missing' } : { state: 'found', item };
  }

  const candidates = await searchAllEntities(pool, viewer, text, CONNECTION_KINDS, CANDIDATES);
  const exact = candidates.filter(
    (candidate) => candidate.title.toLowerCase() === text.toLowerCase(),
  );
  const only = candidates.length === 1 ? candidates[0] : exact.length === 1 ? exact[0] : undefined;
  if (only !== undefined) {
    const item = await findConnectionEnd(pool, only, viewer);
    return item === null ? { state: 'missing' } : { state: 'found', item };
  }
  return candidates.length === 0 ? { state: 'missing' } : { state: 'choose', candidates };
}

function readQuery(query: Record<string, unknown>, field: string): string {
  const value = query[field];
  return typeof value === 'string' ? value.slice(0, MAX_INPUT) : '';
}

export function registerAdminConnectionRoutes(app: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  app.get('/admin/connections', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const fromText = readQuery(query, 'from');
    const toText = readQuery(query, 'to');
    const recordedOnly = readQuery(query, 'recorded') === '1';
    const beforeText = readQuery(query, 'before').trim();
    // A real calendar date, not merely the shape of one, or nothing at all.
    const cutoff =
      /^\d{4}-\d{2}-\d{2}$/.test(beforeText) && isCalendarDate(beforeText) ? beforeText : null;

    const [from, to] = await Promise.all([
      resolveEnd(pool, fromText, request.viewer),
      resolveEnd(pool, toText, request.viewer),
    ]);

    const result =
      from.state === 'found' && to.state === 'found'
        ? await findConnections(pool, from.item, to.item, request.viewer, {
            recordedOnly,
            cutoff,
          })
        : null;

    /** A link that settles one end and keeps everything else as typed. */
    const choose = (field: 'from' | 'to', candidate: PickerResult): string => {
      const params = new URLSearchParams();
      params.set('from', field === 'from' ? `${candidate.kind}:${candidate.slug}` : fromText);
      params.set('to', field === 'to' ? `${candidate.kind}:${candidate.slug}` : toText);
      if (recordedOnly) params.set('recorded', '1');
      if (cutoff !== null) params.set('before', cutoff);
      return `/admin/connections?${params.toString()}`;
    };

    const describe = (field: 'from' | 'to', resolved: Resolved) => ({
      state: resolved.state,
      item: resolved.state === 'found' ? resolved.item : null,
      candidates:
        resolved.state === 'choose'
          ? resolved.candidates.map((candidate) => ({
              title: candidate.title,
              label: KIND_LABELS[candidate.kind] ?? candidate.kind,
              byline: candidate.byline,
              href: choose(field, candidate),
            }))
          : [],
    });

    // The same pair with mentions switched the other way, offered when the
    // strict search finds nothing or the loose one leans on prose.
    const toggle = new URLSearchParams();
    toggle.set('from', fromText);
    toggle.set('to', toText);
    if (!recordedOnly) toggle.set('recorded', '1');
    if (cutoff !== null) toggle.set('before', cutoff);

    return renderPage(
      config,
      request,
      reply,
      'admin/connections',
      {
        fromText,
        toText,
        recordedOnly,
        beforeText,
        cutoff,
        cutoffInvalid: beforeText !== '' && cutoff === null,
        from: describe('from', from),
        to: describe('to', to),
        result,
        kindLabels: KIND_LABELS,
        toggleHref: `/admin/connections?${toggle.toString()}`,
      },
      // Routes between named people, most of them unpublished. Never indexed.
      { noindex: true },
    );
  });
}
