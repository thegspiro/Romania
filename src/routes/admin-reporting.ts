/**
 * Who reported to whom, and when: the government records grouped by sender
 * and recipient.
 *
 * Registered inside the admin scope, so it inherits the guard there. Every
 * read takes the request's `Viewer`; the grouping itself is a pure function
 * over what those reads returned, in `buildReportingFlows`.
 *
 * The chart is an SVG drawn here, with heights as attributes: the CSP refuses
 * inline styles, and a chart that needed a script would be one a reader
 * without it could not see.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { actorId, filterQuery, flashFor, readString } from './form.js';
import { recordAudit } from '../content/audit.js';
import { listEntities } from '../content/entities.js';
import { isCalendarDate } from '../content/timeline.js';
import {
  buildReportingFlows,
  listPartyAliases,
  listReportingDocuments,
  removePartyAlias,
  setPartyAlias,
  MAX_SPELLING,
} from '../content/reporting.js';

const CHART_HEIGHT = 120;
const BAR_WIDTH = 14;
const BAR_GAP = 3;
/** Documents listed under the chart; the rest are counted. */
const LISTED = 200;

function day(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) && isCalendarDate(trimmed) ? trimmed : null;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

export function registerAdminReportingRoutes(app: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  app.get('/admin/reporting', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const from = day(query.from);
    const to = day(query.to);
    const cutoff = day(query.before);
    const channel = text(query.channel, 600);

    const [documents, aliases, organizations] = await Promise.all([
      listReportingDocuments(pool, request.viewer),
      listPartyAliases(pool, request.viewer),
      listEntities(pool, 'organization', request.viewer, { limit: 200 }),
    ]);
    const flows = buildReportingFlows(documents, aliases, {
      from,
      to,
      cutoff,
      channel: channel === '' ? null : channel,
    });

    const peak = Math.max(1, ...flows.buckets.map((bucket) => bucket.count));
    const bars = flows.buckets.map((bucket, index) => {
      const height = Math.round((bucket.count / peak) * CHART_HEIGHT);
      return {
        ...bucket,
        x: index * (BAR_WIDTH + BAR_GAP),
        y: CHART_HEIGHT - height,
        height,
        width: BAR_WIDTH,
        // A label under every bar would overlap; one a week, or every month.
        labelled: flows.bucketUnit === 'month' || index % 7 === 0,
      };
    });

    const keep = { from: from ?? undefined, to: to ?? undefined, before: cutoff ?? undefined };
    const channelHref = (key: string): string =>
      `/admin/reporting?${filterQuery({ ...keep, channel: key })}`;

    return renderPage(
      config,
      request,
      reply,
      'admin/reporting',
      {
        fromText: from ?? '',
        toText: to ?? '',
        beforeText: cutoff ?? '',
        cutoff,
        flows: {
          ...flows,
          documents: flows.documents.slice(0, LISTED),
          moreDocuments: Math.max(0, flows.documents.length - LISTED),
        },
        channels: flows.channels.map((item) => ({ ...item, href: channelHref(item.key) })),
        clearChannelHref: `/admin/reporting?${filterQuery(keep)}`,
        bars,
        chart: {
          // Room past the last bar for the label that starts under it.
          width: Math.max(1, bars.length * (BAR_WIDTH + BAR_GAP)) + 60,
          height: CHART_HEIGHT,
          labelY: CHART_HEIGHT + 14,
          total: CHART_HEIGHT + 20,
        },
        aliases,
        organizations: organizations.items,
        returnTo: `/admin/reporting?${filterQuery({ ...keep, channel: channel || undefined })}`,
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  /** Only to this page: a return address is never taken from the form as given. */
  function back(raw: string, code: string): string {
    const safe =
      raw.startsWith('/admin/reporting') && !raw.startsWith('//') ? raw : '/admin/reporting';
    const [path, search = ''] = safe.split('?', 2);
    const params = new URLSearchParams(search);
    params.set('msg', code);
    return `${path ?? '/admin/reporting'}?${params.toString()}`;
  }

  app.post('/admin/reporting/aliases', async (request, reply) => {
    const spelling = readString(request.body, 'spelling').slice(0, MAX_SPELLING);
    const organizationId = Number(readString(request.body, 'organizationId'));
    const returnTo = readString(request.body, 'returnTo');

    if (!(await setPartyAlias(pool, spelling, organizationId))) {
      return reply.redirect(back(returnTo, 'party_alias_invalid'));
    }
    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'record_party_alias.set',
        detail: { organizationId },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(back(returnTo, 'party_alias_saved'));
  });

  app.post('/admin/reporting/aliases/remove', async (request, reply) => {
    const spelling = readString(request.body, 'spelling').slice(0, MAX_SPELLING);
    const returnTo = readString(request.body, 'returnTo');
    await removePartyAlias(pool, spelling);
    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'record_party_alias.remove',
        detail: {},
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(back(returnTo, 'party_alias_removed'));
  });
}
