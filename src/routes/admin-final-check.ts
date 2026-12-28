/**
 * The final check: what is still open in a manuscript, on one page.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { notFound } from '../http/errors.js';
import { runFinalCheck, type Place } from '../content/final-check.js';
import { findManuscriptById } from '../content/manuscripts.js';
import { MARK_KINDS, MARK_LABELS } from '../content/marks.js';
import { editorHref, flashFor, parseId } from './form.js';

export function registerAdminFinalCheckRoutes(admin: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  admin.get('/admin/manuscripts/:id/check', async (request, reply) => {
    const id = parseId(request);
    const manuscript = await findManuscriptById(pool, id, request.viewer);
    if (manuscript === null) throw notFound(`manuscript ${id}`);

    const check = await runFinalCheck(pool, request.viewer, manuscript);
    const placed = <T extends { place: Place }>(entries: readonly T[]) =>
      entries.map((entry) => ({
        ...entry,
        href:
          entry.place.item === null
            ? `/admin/manuscripts/${id}/edit`
            : editorHref(entry.place.item.kind, entry.place.item.id),
      }));

    return renderPage(
      config,
      request,
      reply,
      'admin/manuscripts/check',
      {
        manuscript,
        check,
        // Source needed first: those are the ones that print.
        marks: MARK_KINDS.map((kind) => ({
          kind,
          label: MARK_LABELS[kind],
          entries: placed(check.marks.filter((mark) => mark.kind === kind)),
        })).filter(({ entries }) => entries.length > 0),
        emptyPieces: check.emptyPieces.map((place) => ({
          title: place.title,
          href: place.item === null ? '' : editorHref(place.item.kind, place.item.id),
        })),
        broken: placed(check.broken),
        withoutPage: placed(check.withoutPage),
        quotations: placed(check.quotations),
      },
      { noindex: true, flash: flashFor(request) },
    );
  });
}
