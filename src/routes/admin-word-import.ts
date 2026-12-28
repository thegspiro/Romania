/**
 * Admin routes for bringing in a Word document: upload, review, confirm.
 *
 * Everything here is an ordinary form and works without JavaScript. While the
 * worker is reading the file, the page asks the browser to load it again.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { badRequest, notFound } from '../http/errors.js';
import { recordAudit } from '../content/audit.js';
import { listManuscripts } from '../content/manuscripts.js';
import {
  MAX_WORD_BYTES,
  PLACES,
  createFromImport,
  discardImport,
  findImport,
  listImports,
  requestImport,
  saveChoices,
  type ImportChoices,
  type Proposal,
} from '../content/word-import.js';
import { actorId, flashFor, parseId, readCheckbox, readInteger, readString } from './form.js';

const PLACE_LABELS = {
  chapter: 'Chapter',
  section: 'Section',
  subsection: 'Subsection',
  join: 'Add to the piece before it',
  outside: 'Keep, outside the dissertation',
  skip: 'Leave out',
} as const;

function readChoices(body: unknown, proposal: Proposal): ImportChoices {
  return {
    destination: readString(body, 'destination'),
    manuscriptTitle: readString(body, 'manuscriptTitle').slice(0, 500),
    pieces: proposal.pieces.map((piece, index) => ({
      title: readString(body, `title-${index}`).slice(0, 500),
      place: PLACES.find((place) => place === readString(body, `place-${index}`)) ?? piece.place,
      order: readInteger(body, `order-${index}`, (index + 1) * 10),
      ticked: piece.slots.flatMap((_slot, at) =>
        readCheckbox(body, `slot-${index}-${at}`) ? [at] : [],
      ),
    })),
  };
}

/** The first bytes of every zip archive, which a .docx is. */
function isZip(contents: Buffer): boolean {
  return contents.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
}

export function registerAdminWordImportRoutes(admin: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  async function listing(
    request: FastifyRequest,
    reply: FastifyReply,
    errors: string[] = [],
  ): Promise<unknown> {
    return renderPage(
      config,
      request,
      reply,
      'admin/imports/index',
      { imports: await listImports(pool), errors, maxMegabytes: MAX_WORD_BYTES / 1024 / 1024 },
      { status: errors.length > 0 ? 400 : 200, noindex: true, flash: flashFor(request) },
    );
  }

  admin.get('/admin/imports', async (request, reply) => listing(request, reply));

  admin.post('/admin/imports', async (request, reply) => {
    const upload = request.upload;
    if (upload === undefined) throw badRequest('Choose a file to upload.');

    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of upload.file) {
      size += (chunk as Buffer).length;
      // Read on past the limit but keep nothing, so the browser finishes
      // sending and gets to see the answer.
      if (size <= MAX_WORD_BYTES) parts.push(chunk as Buffer);
    }
    if (size > MAX_WORD_BYTES || upload.file.truncated) {
      return listing(request, reply, ['That file is too large.']);
    }
    const contents = Buffer.concat(parts);
    if (!isZip(contents)) {
      return listing(request, reply, [
        'Choose a .docx file. An older .doc can be opened in Word and saved as a Word Document.',
      ]);
    }

    const id = await requestImport(pool, { filename: upload.filename, contents });
    return reply.redirect(`/admin/imports/${id}`, 302);
  });

  async function review(
    request: FastifyRequest,
    reply: FastifyReply,
    errors: string[] = [],
  ): Promise<unknown> {
    const found = await findImport(pool, parseId(request));
    if (found === null) throw notFound('word import');
    // The worker writes to the row, so the page only has to look again.
    if (found.state === 'pending') reply.header('refresh', '4');

    const pieces = (found.proposal?.pieces ?? []).map((piece, index) => ({
      ...piece,
      index,
      choice: found.choices.pieces[index]!,
      // The slots' own characters print as nothing, or as a box.
      excerpt: piece.body.replace(/[\uE000-\uF8FF]\d*/g, '').slice(0, 700),
    }));
    const kept = pieces.filter((piece) => piece.choice.place !== 'skip');

    return renderPage(
      config,
      request,
      reply,
      'admin/imports/review',
      {
        wordImport: found,
        pieces,
        errors,
        places: PLACES.map((value) => ({ value, label: PLACE_LABELS[value] })),
        manuscripts: await listManuscripts(pool, request.viewer),
        keptWords: kept.reduce((sum, piece) => sum + piece.words + piece.titleWords, 0),
        quotations: pieces.flatMap((piece) => piece.slots.filter((slot) => slot.kind !== 'note'))
          .length,
        notes: pieces.flatMap((piece) => piece.slots.filter((slot) => slot.kind === 'note')).length,
      },
      { status: errors.length > 0 ? 400 : 200, noindex: true, flash: flashFor(request) },
    );
  }

  admin.get('/admin/imports/:id', async (request, reply) => review(request, reply));

  admin.post('/admin/imports/:id', async (request, reply) => {
    const id = parseId(request);
    const found = await findImport(pool, id);
    if (found === null) throw notFound('word import');
    if (found.proposal === null) return reply.redirect(`/admin/imports/${id}`, 302);

    // Kept either way, so a refusal below does not cost an hour of ticking.
    const choices = readChoices(request.body, found.proposal);
    await saveChoices(pool, id, choices);
    if (readString(request.body, 'then') !== 'create') {
      return reply.redirect(`/admin/imports/${id}?msg=import_saved`, 302);
    }

    const outcome = await createFromImport(pool, id, choices);
    if (!outcome.ok) {
      const messages = {
        not_ready: 'This import has already been used.',
        nothing_chosen: 'Every piece is set to be left out, so there is nothing to create.',
        unknown_manuscript: 'Choose where the pieces should go.',
      };
      return review(request, reply, [messages[outcome.reason]]);
    }

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'word.import',
        itemId: outcome.manuscriptId,
        detail: { filename: found.filename, created: outcome.created },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(
      outcome.manuscriptId === null
        ? '/admin/essays?msg=import_created'
        : `/admin/manuscripts/${outcome.manuscriptId}/outline?msg=import_created`,
      302,
    );
  });

  admin.post('/admin/imports/:id/discard', async (request, reply) => {
    await discardImport(pool, parseId(request));
    return reply.redirect('/admin/imports?msg=import_discarded', 302);
  });
}
