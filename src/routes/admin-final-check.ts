/**
 * The final check, the committee copy made from it, and what the university
 * asks of that copy.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ResolvedContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { badRequest, notFound } from '../http/errors.js';
import { recordAudit } from '../content/audit.js';
import { SourceNeededError, requestBuild } from '../content/builds.js';
import {
  LINE_SPACINGS,
  MARGIN_LIMITS,
  MARGIN_SIDES,
  PAGE_NUMBER_PLACES,
  findCommitteeSettings,
  missingParts,
  readCommitteeFormat,
  saveCommitteeFormat,
  setWordTemplate,
  type CommitteeFormat,
} from '../content/committee-format.js';
import { PARTS, PART_LABELS, listParts } from '../content/document-parts.js';
import { runFinalCheck, type Place } from '../content/final-check.js';
import { findManuscriptById, type ManuscriptRecord } from '../content/manuscripts.js';
import { MARK_KINDS, MARK_LABELS } from '../content/marks.js';
import { insertFileObject } from '../files/repository.js';
import { storeBuffer } from '../files/storage.js';
import {
  actorId,
  editorHref,
  flashFor,
  isZip,
  parseId,
  readCheckbox,
  readString,
  readUpload,
} from './form.js';

const MAX_TEMPLATE_BYTES = 20 * 1024 * 1024;

const SPACING_LABELS = { double: 'Double', one_and_a_half: 'One and a half', single: 'Single' };
const PLACE_LABELS = {
  bottom_center: 'Bottom, in the middle',
  bottom_right: 'Bottom right',
  top_right: 'Top right',
};

export function registerAdminFinalCheckRoutes(
  admin: FastifyInstance,
  context: ResolvedContext,
): void {
  const { config, pool, storage } = context;

  async function manuscriptFrom(request: FastifyRequest): Promise<ManuscriptRecord> {
    const id = parseId(request);
    const manuscript = await findManuscriptById(pool, id, request.viewer);
    if (manuscript === null) throw notFound(`manuscript ${id}`);
    return manuscript;
  }

  admin.get('/admin/manuscripts/:id/check', async (request, reply) => {
    const manuscript = await manuscriptFrom(request);
    const check = await runFinalCheck(pool, request.viewer, manuscript);
    const settings = await findCommitteeSettings(pool, manuscript.id);
    const placed = <T extends { place: Place }>(entries: readonly T[]) =>
      entries.map((entry) => ({
        ...entry,
        href:
          entry.place.item === null
            ? `/admin/manuscripts/${manuscript.id}/edit`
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
        settings,
        sourceNeeded: check.marks.filter((mark) => mark.kind === 'source-needed').length,
        required: missingParts(settings.format, await listParts(pool, manuscript), manuscript).map(
          ({ part, reason }) => ({ label: PART_LABELS[part], reason }),
        ),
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

  admin.post('/admin/manuscripts/:id/committee-copy', async (request, reply) => {
    const manuscript = await manuscriptFrom(request);
    const format = readString(request.body, 'format');
    if (format !== 'pdf' && format !== 'docx') throw badRequest('Unknown format.');

    let result;
    try {
      result = await requestBuild(pool, config, storage, manuscript, {
        format,
        layout: 'committee',
        audience: 'admin',
        requestedBy: request.viewer.kind === 'admin' ? request.viewer.userId : null,
      });
    } catch (error) {
      if (!(error instanceof SourceNeededError)) throw error;
      return reply.redirect(
        `/admin/manuscripts/${manuscript.id}/check?msg=committee_source_needed`,
      );
    }

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.update',
        itemId: manuscript.id,
        detail: {
          kind: 'manuscript.build',
          buildId: result.buildId,
          format,
          layout: 'committee',
          audience: 'admin',
          sections: result.sectionCount,
          withheldCitations: result.withheldCitations,
        },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(
      `/admin/manuscripts/${manuscript.id}/outline?msg=committee_copy_queued#compile`,
    );
  });

  // --- What the university asks ----------------------------------------------

  async function settingsPage(
    request: FastifyRequest,
    reply: FastifyReply,
    manuscript: ManuscriptRecord,
    submitted?: { format: CommitteeFormat; errors: string[] },
    templateErrors: string[] = [],
  ): Promise<unknown> {
    const settings = await findCommitteeSettings(pool, manuscript.id);
    const format = submitted?.format ?? settings.format;
    const errors = [...(submitted?.errors ?? []), ...templateErrors];
    return renderPage(
      config,
      request,
      reply,
      'admin/manuscripts/university',
      {
        manuscript,
        settings,
        format,
        errors,
        spacings: LINE_SPACINGS.map((value) => ({ value, label: SPACING_LABELS[value] })),
        places: PAGE_NUMBER_PLACES.map((value) => ({ value, label: PLACE_LABELS[value] })),
        sides: MARGIN_SIDES,
        limits: MARGIN_LIMITS,
        parts: PARTS.map((part) => ({
          part,
          label: PART_LABELS[part],
          isRequired: format.requiredParts.includes(part),
        })),
        maxMegabytes: MAX_TEMPLATE_BYTES / 1024 / 1024,
      },
      { status: errors.length > 0 ? 400 : 200, noindex: true, flash: flashFor(request) },
    );
  }

  admin.get('/admin/manuscripts/:id/university', async (request, reply) =>
    settingsPage(request, reply, await manuscriptFrom(request)),
  );

  admin.post('/admin/manuscripts/:id/university', async (request, reply) => {
    const manuscript = await manuscriptFrom(request);
    const { body } = request;
    const submitted = readCommitteeFormat({
      lineSpacing: readString(body, 'lineSpacing'),
      pageNumbers: readString(body, 'pageNumbers'),
      margins: Object.fromEntries(
        MARGIN_SIDES.map((side) => [side, readString(body, `margin_${side}`)]),
      ),
      requiredParts: PARTS.filter((part) => readCheckbox(body, `required_${part}`)),
    });
    if (submitted.errors.length > 0) return settingsPage(request, reply, manuscript, submitted);
    await saveCommitteeFormat(pool, manuscript.id, submitted.format);
    return reply.redirect(`/admin/manuscripts/${manuscript.id}/university?msg=university_saved`);
  });

  admin.post('/admin/manuscripts/:id/university/template', async (request, reply) => {
    const manuscript = await manuscriptFrom(request);
    if (request.upload === undefined) throw badRequest('Choose a file to upload.');
    const { filename } = request.upload;
    const contents = await readUpload(request.upload, MAX_TEMPLATE_BYTES);
    if (contents === null) {
      return settingsPage(request, reply, manuscript, undefined, ['That file is too large.']);
    }
    // Not .docm or .dotm: macros have no place in a file sent to a committee.
    if (!isZip(contents) || !/\.(docx|dotx)$/i.test(filename)) {
      return settingsPage(request, reply, manuscript, undefined, [
        'Choose a .docx or .dotx file. An older template can be opened in Word and saved as one.',
      ]);
    }

    const stored = await storeBuffer(storage, contents);
    const fileId = await insertFileObject(pool, {
      ...stored,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      originalFilename: filename,
    });
    await setWordTemplate(pool, manuscript.id, fileId);
    return reply.redirect(`/admin/manuscripts/${manuscript.id}/university?msg=word_template_saved`);
  });

  admin.post('/admin/manuscripts/:id/university/template/remove', async (request, reply) => {
    const manuscript = await manuscriptFrom(request);
    await setWordTemplate(pool, manuscript.id, null);
    return reply.redirect(
      `/admin/manuscripts/${manuscript.id}/university?msg=word_template_removed`,
    );
  });
}
