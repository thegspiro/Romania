/**
 * Admin routes for claims: the Arguments page, one claim's page, and the forms
 * the panel beside the text posts to.
 *
 * Every form works as an ordinary page. The panel asks for JSON so that it can
 * stay beside the text.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import type { AppContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { badRequest, notFound } from '../http/errors.js';
import { queryOne } from '../db/pool.js';
import { recordAudit, type AuditAction } from '../content/audit.js';
import { isMarkCode } from '../content/marks.js';
import {
  CLAIM_FILTERS,
  CLAIM_POSITIONS,
  FILTER_LABELS,
  MAX_CLAIM_NOTE,
  MAX_CLAIM_PAGES,
  MAX_WORDING,
  POSITION_LABELS,
  deleteClaim,
  findClaim,
  isClaimPosition,
  listClaims,
  matchesFilter,
  removeClaimSource,
  saveClaim,
  setClaimSource,
  addClaimSource,
  startClaim,
  wordingFrom,
} from '../content/claims.js';
import {
  actorId,
  editorHref,
  flashFor,
  parseId,
  readInteger,
  readString,
  safeReturn,
} from './form.js';

const SLUG = /^[a-z0-9-]{1,190}$/;
/** How many earlier claims the Claim menu offers at once. */
const OFFERED = 8;

export function registerAdminClaimRoutes(admin: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  function readCode(request: FastifyRequest): string {
    const { code } = request.params as { code: string };
    if (!isMarkCode(code)) throw notFound(`claim "${code}"`);
    return code;
  }

  function answer(
    request: FastifyRequest,
    reply: FastifyReply,
    done: boolean,
    message: string,
    refusal = 400,
  ): FastifyReply {
    if (request.headers.accept?.includes('application/json')) {
      return reply.status(done ? 200 : refusal).send({ done });
    }
    return reply.redirect(`${safeReturn(readString(request.body, 'returnTo'))}?msg=${message}`);
  }

  async function audit(
    request: FastifyRequest,
    action: AuditAction,
    detail: object,
  ): Promise<void> {
    await recordAudit(
      pool,
      { actor: actorId(request), action, detail: { ...detail }, ip: request.ip },
      request.log,
    );
  }

  admin.get('/admin/arguments', async (request, reply) => {
    const { show } = request.query as { show?: unknown };
    const chosen = CLAIM_FILTERS.find((filter) => filter === show);
    const all = await listClaims(pool, request.viewer);
    const claims = chosen === undefined ? all : all.filter((claim) => matchesFilter(claim, chosen));
    return renderPage(
      config,
      request,
      reply,
      'admin/arguments/index',
      {
        rows: claims.map((claim) => ({
          ...claim,
          // Once per piece, however often the piece makes it.
          where: [...new Map(claim.places.map((place) => [place.itemId, place])).values()].map(
            (place) => ({
              title: place.title,
              href: `${editorHref(place.kind, place.itemId)}#claim-${claim.code}`,
            }),
          ),
          counts: CLAIM_POSITIONS.map(
            (position) => claim.sources.filter((source) => source.position === position).length,
          ),
        })),
        total: all.length,
        filters: CLAIM_FILTERS.map((filter) => ({
          filter,
          label: FILTER_LABELS[filter],
          count: all.filter((claim) => matchesFilter(claim, filter)).length,
        })),
        chosen: chosen ?? '',
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  admin.get('/admin/arguments/:code', async (request, reply) => {
    const code = readCode(request);
    const claim = await findClaim(pool, request.viewer, code);
    if (claim === null) throw notFound(`claim ${code}`);
    return renderPage(
      config,
      request,
      reply,
      'admin/arguments/claim',
      {
        claim,
        places: claim.places.map((place) => ({
          ...place,
          href: `${editorHref(place.kind, place.itemId)}#claim-${code}`,
        })),
        positions: CLAIM_POSITIONS,
        positionLabels: POSITION_LABELS,
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  /** Claims already made, for making one of them again somewhere else. */
  admin.get('/admin/claim-search', async (request, reply) => {
    const { q } = request.query as { q?: unknown };
    const words = (typeof q === 'string' ? q : '').toLowerCase().split(/\s+/).filter(Boolean);
    const claims = (await listClaims(pool, request.viewer)).filter((claim) =>
      words.every((word) => claim.wording.toLowerCase().includes(word)),
    );
    return reply.type('application/json').send({
      total: claims.length,
      claims: claims.slice(0, OFFERED).map(({ code, wording, places }) => ({
        code,
        wording,
        where: places[0]?.title ?? 'No longer in the text',
      })),
    });
  });

  /** The moment a claim is marked in the editor. */
  admin.post('/admin/claims/:code/start', async (request, reply) => {
    const code = readCode(request);
    const selected = readString(request.body, 'selected');
    const before = readString(request.body, 'before');
    if (selected.length > 20_000 || before.length > 2_000_000) {
      throw badRequest('That is too long to be one claim.');
    }
    await startClaim(pool, code, wordingFrom(before, selected));
    await audit(request, 'claim.create', { code });
    return reply.type('application/json').send({ done: true });
  });

  admin.post('/admin/claims/:code', async (request, reply) => {
    const code = readCode(request);
    const wording = readString(request.body, 'wording').trim();
    const note = readString(request.body, 'note');
    if (wording === '') return answer(request, reply, false, 'claim_unworded');
    if (wording.length > MAX_WORDING) throw badRequest('That wording is too long for one claim.');
    if (note.length > MAX_CLAIM_NOTE) throw badRequest('That note is too long.');
    if (!(await saveClaim(pool, code, wording, note))) throw notFound(`claim ${code}`);
    await audit(request, 'claim.update', { code });
    return answer(request, reply, true, 'claim_saved');
  });

  admin.post('/admin/claims/:code/sources', async (request, reply) => {
    const code = readCode(request);
    const position = readString(request.body, 'position');
    const pages = readString(request.body, 'pages');
    const note = readString(request.body, 'note');
    if (pages.length > MAX_CLAIM_PAGES) throw badRequest('Those page numbers are too long.');
    if (note.length > MAX_CLAIM_NOTE) throw badRequest('That note is too long.');

    if (!isClaimPosition(position)) return answer(request, reply, false, 'claim_source_invalid');

    // The form beside a source already there names it by id; the one that adds
    // another by its slug.
    const existing = readInteger(request.body, 'sourceId', 0);
    const sourceId = existing || (await sourceIdOf(readString(request.body, 'sourceSlug').trim()));
    const input = { position, pages, note };
    if (existing === 0) {
      const outcome = await addClaimSource(pool, code, sourceId, input);
      if (outcome === 'already_there') {
        return answer(request, reply, false, 'claim_source_there', 409);
      }
      if (outcome === 'invalid') return answer(request, reply, false, 'claim_source_invalid');
    } else if (!(await setClaimSource(pool, code, sourceId, input))) {
      return answer(request, reply, false, 'claim_source_invalid');
    }
    await audit(request, 'claim.source', { code, sourceId, position });
    return answer(request, reply, true, 'claim_source_saved');
  });

  admin.post('/admin/claims/:code/sources/:id/remove', async (request, reply) => {
    const code = readCode(request);
    const sourceId = parseId(request);
    if (await removeClaimSource(pool, code, sourceId)) {
      await audit(request, 'claim.source_remove', { code, sourceId });
    }
    return answer(request, reply, true, 'claim_source_removed');
  });

  admin.post('/admin/claims/:code/delete', async (request, reply) => {
    const code = readCode(request);
    const outcome = await deleteClaim(pool, code);
    if (outcome === 'not_found') throw notFound(`claim ${code}`);
    if (outcome === 'in_text') return reply.redirect(`/admin/arguments/${code}?msg=claim_in_text`);
    await audit(request, 'claim.delete', { code });
    return reply.redirect('/admin/arguments?msg=claim_deleted');
  });

  async function sourceIdOf(slug: string): Promise<number> {
    if (!SLUG.test(slug)) return 0;
    const row = await queryOne<RowDataPacket & { id: number }>(
      pool,
      `SELECT id FROM content_item WHERE kind = 'source' AND slug = ?`,
      [slug],
    );
    return row === null ? 0 : Number(row.id);
  }
}
