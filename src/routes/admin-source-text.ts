/**
 * Admin routes for the text of sources: bringing in files, pasting and
 * correcting pages, and finding a passage while writing.
 *
 * All of it is behind the administrator's guard, and the reads refuse anybody
 * else on their own as well. There is no public counterpart to any page here.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import type { AppContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { badRequest, notFound } from '../http/errors.js';
import { queryOne } from '../db/pool.js';
import { recordAudit, type AuditAction } from '../content/audit.js';
import { SOURCE_TYPES } from '../citations/csl.js';
import { findSourceById, type SourceRecord } from '../content/sources.js';
import {
  DESCRIBED,
  MAX_LABEL,
  MAX_PAGE_LENGTH,
  MAX_TEXT_BYTES,
  addPage,
  countPages,
  createFromTextImport,
  deletePage,
  deleteText,
  discardTextImport,
  findPage,
  findPosition,
  findTextImport,
  listTextImports,
  requestTextImport,
  savePage,
  searchTexts,
  suggestSource,
  type Described,
  type TextImport,
} from '../content/source-text.js';
import {
  actorId,
  flashFor,
  parseId,
  readInteger,
  readString,
  readUpload,
  safeReturn,
} from './form.js';

const REFUSALS = {
  not_ready: 'This file has already been used.',
  unknown_source: 'Choose the source this text belongs to from the list, or make a new one.',
  has_text:
    'That source already has a text. Open it and delete the text first if this file should replace it.',
  untitled: 'A new source needs a title.',
} as const;

export function registerAdminSourceTextRoutes(admin: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  async function audit(
    request: FastifyRequest,
    action: AuditAction,
    itemId: number,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await recordAudit(
      pool,
      { actor: actorId(request), action, itemId, detail, ip: request.ip },
      request.log,
    );
  }

  // --- Files -----------------------------------------------------------------

  async function listing(
    request: FastifyRequest,
    reply: FastifyReply,
    errors: string[] = [],
  ): Promise<unknown> {
    const { q } = request.query as { q?: unknown };
    const query = typeof q === 'string' ? q : '';
    return renderPage(
      config,
      request,
      reply,
      'admin/source-texts/index',
      {
        imports: await listTextImports(pool),
        errors,
        maxMegabytes: MAX_TEXT_BYTES / 1024 / 1024,
        query,
        found: query === '' ? null : await searchTexts(pool, request.viewer, query),
      },
      { status: errors.length > 0 ? 400 : 200, noindex: true, flash: flashFor(request) },
    );
  }

  admin.get('/admin/source-texts', async (request, reply) => listing(request, reply));

  admin.post('/admin/source-texts', async (request, reply) => {
    if (request.upload === undefined) throw badRequest('Choose a file to upload.');
    const filename = request.upload.filename;
    const contents = await readUpload(request.upload, MAX_TEXT_BYTES);
    if (contents === null) return listing(request, reply, [`${filename} is too large.`]);
    if (!/\.html?$/i.test(filename)) {
      return listing(request, reply, [`${filename} is not an HTML file.`]);
    }
    const id = await requestTextImport(pool, { filename, contents });
    return reply.redirect(`/admin/source-texts/${id}`, 302);
  });

  async function review(
    request: FastifyRequest,
    reply: FastifyReply,
    found: TextImport,
    submitted?: { described: Described; choice: string; slug: string },
    errors: string[] = [],
  ): Promise<unknown> {
    if (found.state === 'pending') reply.header('refresh', '4');
    const suggested =
      found.state === 'ready'
        ? await suggestSource(pool, request.viewer, found.described.title)
        : null;
    const described = submitted?.described ?? found.described;
    const numbered = found.pages.find((page) => page.label !== '');
    return renderPage(
      config,
      request,
      reply,
      'admin/source-texts/review',
      {
        textImport: found,
        described,
        sourceTypes: SOURCE_TYPES,
        suggested,
        choice: submitted?.choice ?? (suggested === null ? 'new' : 'existing'),
        slug: submitted?.slug ?? suggested?.slug ?? '',
        missing: [
          ...(described.issued === '' ? ['the year'] : []),
          ...(described.type === 'chapter' && described.containerTitle === ''
            ? ['the title of the book it is in']
            : []),
          ...(described.type === 'article-journal' && described.containerTitle === ''
            ? ['the name of the journal']
            : []),
          ...(described.authors === '' && described.editors === '' ? ['who wrote it'] : []),
        ],
        unnumbered: found.pages.filter((page) => page.label === '').length,
        firstLabel: numbered?.label ?? '',
        lastLabel: found.pages.findLast((page) => page.label !== '')?.label ?? '',
        sample: (numbered ?? found.pages[0])?.body.slice(0, 900) ?? '',
        errors,
      },
      { status: errors.length > 0 ? 400 : 200, noindex: true, flash: flashFor(request) },
    );
  }

  async function importFrom(request: FastifyRequest): Promise<TextImport> {
    const found = await findTextImport(pool, parseId(request));
    if (found === null) throw notFound('source text import');
    return found;
  }

  admin.get('/admin/source-texts/:id', async (request, reply) =>
    review(request, reply, await importFrom(request)),
  );

  admin.post('/admin/source-texts/:id', async (request, reply) => {
    const found = await importFrom(request);
    const described = Object.fromEntries(
      DESCRIBED.map((field) => [field, readString(request.body, field).slice(0, 2000)]),
    ) as Described;
    const choice = readString(request.body, 'choice') === 'existing' ? 'existing' : 'new';
    const slug = readString(request.body, 'sourceSlug').trim();

    const outcome = await createFromTextImport(
      pool,
      found.id,
      choice === 'existing' ? { slug } : { described },
    );
    if (!outcome.ok) {
      return review(request, reply, found, { described, choice, slug }, [REFUSALS[outcome.reason]]);
    }
    await audit(request, 'source.text', outcome.sourceId, {
      filename: found.filename,
      pages: outcome.pages,
      created: outcome.created,
    });
    return reply.redirect('/admin/source-texts?msg=source_text_added', 302);
  });

  admin.post('/admin/source-texts/:id/discard', async (request, reply) => {
    await discardTextImport(pool, parseId(request));
    return reply.redirect('/admin/source-texts?msg=import_discarded', 302);
  });

  // --- One source's text -----------------------------------------------------

  async function sourceFrom(request: FastifyRequest): Promise<SourceRecord> {
    const source = await findSourceById(pool, parseId(request), request.viewer);
    if (source === null) throw notFound('source');
    return source;
  }

  admin.get('/admin/sources/:id/text', async (request, reply) => {
    const source = await sourceFrom(request);
    const asked = request.query as { page?: unknown; label?: unknown; q?: unknown };
    const query = typeof asked.q === 'string' ? asked.q : '';

    let position = Number(typeof asked.page === 'string' ? asked.page : 0);
    if (!Number.isSafeInteger(position) || position < 0) position = 0;
    let unknownLabel = '';
    if (typeof asked.label === 'string' && asked.label.trim() !== '') {
      const at = await findPosition(pool, request.viewer, source.id, asked.label);
      if (at === null) unknownLabel = asked.label.trim();
      else position = at;
    }

    const page = await findPage(pool, request.viewer, source.id, position);
    if (page === null && position > 0) throw notFound(`page ${position} of source ${source.id}`);
    return renderPage(
      config,
      request,
      reply,
      'admin/source-texts/source',
      {
        source,
        page,
        counts: await countPages(pool, request.viewer, source.id),
        unknownLabel,
        query,
        found:
          query === ''
            ? null
            : await searchTexts(pool, request.viewer, query, { sourceId: source.id }),
        maxLabel: MAX_LABEL,
        // After "45" the next page pasted is most likely "46". Between two
        // pages there is nothing to guess.
        nextLabel: page === null || page.next !== null ? '' : following(page.label),
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  function readPage(request: FastifyRequest): { label: string; body: string } {
    const label = readString(request.body, 'label');
    const body = readString(request.body, 'body');
    if (label.trim().length > MAX_LABEL) throw badRequest('That page number is too long.');
    if (body.length > MAX_PAGE_LENGTH) throw badRequest('That page is too long.');
    return { label, body };
  }

  admin.post('/admin/sources/:id/text', async (request, reply) => {
    const source = await sourceFrom(request);
    const after = readInteger(request.body, 'after', -1);
    const position = await addPage(
      pool,
      source.id,
      readPage(request),
      after >= 0 ? after : undefined,
    );
    if (position === null) {
      return reply.redirect(`/admin/sources/${source.id}/text?msg=source_page_empty`);
    }
    await audit(request, 'source.text', source.id, { added: position });
    return reply.redirect(
      `/admin/sources/${source.id}/text?page=${position}&msg=source_page_added#add-page`,
    );
  });

  admin.post('/admin/sources/:id/text/:position', async (request, reply) => {
    const source = await sourceFrom(request);
    const position = parseId(request, 'position');
    if (readString(request.body, 'then') === 'delete') {
      await deletePage(pool, source.id, position);
      await audit(request, 'source.text', source.id, { removed: position });
      return reply.redirect(`/admin/sources/${source.id}/text?msg=source_page_deleted`);
    }
    const saved = await savePage(pool, source.id, position, readPage(request));
    if (saved) await audit(request, 'source.text', source.id, { corrected: position });
    return reply.redirect(
      `/admin/sources/${source.id}/text?page=${position}&msg=${saved ? 'source_page_saved' : 'source_page_empty'}`,
    );
  });

  admin.post('/admin/sources/:id/text/delete', async (request, reply) => {
    const source = await sourceFrom(request);
    await deleteText(pool, source.id);
    await audit(request, 'source.text', source.id, { removed: 'all' });
    return reply.redirect(
      `${safeReturn(`/admin/sources/${source.id}/text`)}?msg=source_text_deleted`,
    );
  });

  // --- Beside the text -------------------------------------------------------

  // Both answer with a piece of the panel, from the same kind of template as
  // the rest of it, so titles and passages are escaped in one place.

  admin.get('/admin/text-search', async (request, reply) => {
    const { q } = request.query as { q?: unknown };
    const query = typeof q === 'string' ? q : '';
    return renderPage(
      config,
      request,
      reply,
      'admin/source-texts/panel-results',
      { query, found: await searchTexts(pool, request.viewer, query) },
      { noindex: true },
    );
  });

  admin.get('/admin/text-page', async (request, reply) => {
    const asked = request.query as { source?: unknown; page?: unknown };
    const sourceId = Number(asked.source);
    const position = Number(asked.page);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(position) || position < 0) {
      throw notFound('source page');
    }
    const source = await queryOne<RowDataPacket & { id: number; slug: string; title: string }>(
      pool,
      `SELECT id, slug, title FROM content_item WHERE id = ? AND kind = 'source'`,
      [sourceId],
    );
    const page = await findPage(pool, request.viewer, sourceId, position);
    if (source === null || page === null) throw notFound('source page');
    return renderPage(
      config,
      request,
      reply,
      'admin/source-texts/panel-page',
      { source, page, paragraphs: page.body.split(/\n\n+/) },
      { noindex: true },
    );
  });
}

/** "46" after "45", and nothing after "xii" or "Plate 3". */
function following(label: string): string {
  return /^\d{1,6}$/.test(label) ? String(Number(label) + 1) : '';
}
