/**
 * Admin routes for the panel beside the text, and for the links it reads.
 *
 * One pair of link routes serves every page that can record a link: the
 * writing screen, a source's own page, and a person's, organization's, place's
 * or event's. Each posts ordinary form fields and works without JavaScript;
 * the panel asks for JSON so it can stay on the page.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import type { AppContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { badRequest, notFound } from '../http/errors.js';
import { queryOne } from '../db/pool.js';
import { POSITION_LABELS } from '../content/claims.js';
import { recordAudit } from '../content/audit.js';
import { findEssayById } from '../content/essays.js';
import { SHOWN, loadSectionMaterial } from '../content/section-material.js';
import { clearSourceLink, isSourceLinkKind, setSourceLink } from '../content/source-links.js';
import { actorId, parseId, readInteger, readString, safeReturn } from './form.js';

const SLUG = /^[a-z0-9-]{1,190}$/;

export function registerAdminSourceLinkRoutes(admin: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  async function idBySlug(kind: string, slug: string): Promise<number> {
    if (!SLUG.test(slug)) return 0;
    const row = await queryOne<RowDataPacket & { id: number }>(
      pool,
      'SELECT id FROM content_item WHERE kind = ? AND slug = ?',
      [kind, slug],
    );
    return row === null ? 0 : Number(row.id);
  }

  /** Each end arrives as an id, or as a slug typed into a form. */
  async function readEnds(body: unknown): Promise<{ sourceId: number; targetId: number }> {
    const kind = readString(body, 'targetKind');
    return {
      sourceId:
        readInteger(body, 'sourceId', 0) ||
        (await idBySlug('source', readString(body, 'sourceSlug').trim())),
      targetId:
        readInteger(body, 'targetId', 0) ||
        (isSourceLinkKind(kind) ? await idBySlug(kind, readString(body, 'targetSlug').trim()) : 0),
    };
  }

  function answer(
    request: FastifyRequest,
    reply: FastifyReply,
    done: boolean,
    code: string,
  ): FastifyReply {
    if (request.headers.accept?.includes('application/json')) {
      return reply.status(done ? 200 : 400).send({ done });
    }
    const target = safeReturn(readString(request.body, 'returnTo'));
    return reply.redirect(`${target}?msg=${done ? code : 'source_link_invalid'}`);
  }

  admin.post('/admin/source-links', async (request, reply) => {
    const { sourceId, targetId } = await readEnds(request.body);
    const relation = readString(request.body, 'relation') === 'hidden' ? 'hidden' : 'linked';
    const done = await setSourceLink(pool, sourceId, targetId, relation);

    if (done) {
      await recordAudit(
        pool,
        {
          actor: actorId(request),
          action: 'source.link',
          itemId: sourceId,
          detail: { targetId, relation },
          ip: request.ip,
        },
        request.log,
      );
    }
    return answer(request, reply, done, 'source_linked');
  });

  admin.post('/admin/source-links/remove', async (request, reply) => {
    const { sourceId, targetId } = await readEnds(request.body);
    if (await clearSourceLink(pool, sourceId, targetId)) {
      await recordAudit(
        pool,
        {
          actor: actorId(request),
          action: 'source.unlink',
          itemId: sourceId,
          detail: { targetId },
          ip: request.ip,
        },
        request.log,
      );
    }
    // Removing what is already gone leaves things as they were asked to be.
    return answer(request, reply, true, 'source_unlinked');
  });

  /**
   * The panel for the text as it stands in the editor, saved or not.
   *
   * Returns the same template the page was built with, so the panel has one
   * definition and the script never builds markup out of titles.
   */
  admin.post('/admin/essays/:id/material', async (request, reply) => {
    const id = parseId(request);
    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);

    const markdown = readString(request.body, 'bodyMarkdown');
    if (markdown.length > 2_000_000) throw badRequest('That body is too long.');

    return renderPage(
      config,
      request,
      reply,
      'admin/essays/material',
      {
        essay,
        shown: SHOWN,
        positionLabels: POSITION_LABELS,
        material: await loadSectionMaterial(pool, request.viewer, {
          essayId: id,
          markdown,
          paragraph: readString(request.body, 'paragraph'),
        }),
      },
      { noindex: true },
    );
  });
}
