/**
 * Admin routes for manuscripts: the outline, compiling it to a document, and
 * choosing which compiled document the public may download.
 *
 * A compiled file is a single object containing many sections, so it is the
 * one place a mistake would disclose everything at once. Two things follow.
 * The download route here requires an authenticated administrator and serves
 * any build regardless of `audience`. And publishing a build for public
 * download is a separate act with its own conditions, all of which live in
 * `publishBuild` rather than in the handler below -- the same argument as the
 * visibility chokepoint: one place to audit, and no second copy in a route to
 * fall out of step.
 */
import type { FastifyInstance } from 'fastify';
import type { ResolvedContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import { badRequest, notFound } from '../http/errors.js';
import { isVisibility } from '../content/visibility.js';
import {
  SECTION_ROLES,
  createManuscript,
  deleteManuscript,
  findManuscriptById,
  isSectionRole,
  UnknownChapterError,
  switchableSections,
  listManuscripts,
  listSections,
  updateManuscript,
  type ManuscriptInput,
  type SectionRecord,
  type WordTarget,
} from '../content/manuscripts.js';
import {
  BUILD_FORMATS,
  BUILD_MEDIA,
  buildFilename,
  buildLabel,
  findBuild,
  isBuildAudience,
  isBuildFormat,
  isBuildLayout,
  listBuilds,
  publishBuild,
  requestBuild,
  withdrawBuild,
} from '../content/builds.js';
import {
  PARTS,
  PART_LABELS,
  STORED_PARTS,
  listParts,
  partState,
  saveSwitches,
  type Part,
} from '../content/document-parts.js';
import { isAppendixStart, startAppendix } from '../content/appendix-drafts.js';
import { withTransaction } from '../db/pool.js';
import { findFileObject } from '../files/repository.js';
import { StorageObjectNotFoundError } from '../files/backend.js';
import {
  STEPS,
  addPiece,
  changePiece,
  describeOutline,
  listUnplaced,
  moveBranch,
  removePiece,
  stepBranch,
  type MoveOutcome,
} from '../content/outline.js';
import { MAX_REVISION_NAME, nameWholeManuscript } from '../content/revision-names.js';
import { recordAudit } from '../content/audit.js';
import {
  actorId,
  editorHref,
  flashFor,
  parseId,
  readCheckbox,
  readInteger,
  readString,
} from './form.js';

const ROLE_LABELS = {
  front_matter: 'Front matter',
  body: 'Chapter or section',
  appendix: 'Appendix',
  back_matter: 'Back matter',
} as const;

export const STATUS_LABELS = { draft: 'Draft', in_review: 'In review', final: 'Final' } as const;

/** Longer than any chapter, and short enough for the column. */
const MAX_WORD_TARGET = 1_000_000;

/** One number is a target; two are a range, whichever way round. */
function readWordTarget(body: unknown): WordTarget | null {
  const given = [readInteger(body, 'targetLow', 0), readInteger(body, 'targetHigh', 0)]
    .filter((value) => value > 0)
    .map((value) => Math.min(value, MAX_WORD_TARGET));
  return given.length === 0 ? null : { low: Math.min(...given), high: Math.max(...given) };
}

function readManuscriptForm(body: unknown): { input: ManuscriptInput; errors: string[] } {
  const errors: string[] = [];
  const fields = (body ?? {}) as Record<string, unknown>;

  const title = readString(body, 'title').trim();
  if (title === '') errors.push('A title is required.');

  const visibilityRaw = readString(body, 'visibility') || 'private';

  return {
    input: {
      title,
      subtitle: readString(body, 'subtitle'),
      summary: readString(body, 'summary'),
      visibility: isVisibility(visibilityRaw) ? visibilityRaw : 'private',
      noindex: readCheckbox(body, 'noindex'),
      authorName: readString(body, 'authorName'),
      degree: readString(body, 'degree'),
      institution: readString(body, 'institution'),
      submittedOn: readString(body, 'submittedOn'),
      abstractMarkdown: readString(body, 'abstractMarkdown'),
      acknowledgementsMarkdown: readString(body, 'acknowledgementsMarkdown'),
      numberSections: readCheckbox(body, 'numberSections'),
      partTexts: Object.fromEntries(
        STORED_PARTS.filter((part) => typeof fields[part] === 'string').map((part) => [
          part,
          readString(body, part),
        ]),
      ),
    },
    errors,
  };
}

/**
 * The switches as posted. An unticked box posts nothing, so the pieces they
 * were offered for are read from the outline rather than from the form.
 */
function readSwitches(
  body: unknown,
  outline: readonly SectionRecord[],
): { parts: Set<Part>; sections: Map<number, boolean> } {
  return {
    parts: new Set(PARTS.filter((part) => readCheckbox(body, `part_${part}`))),
    sections: new Map(
      switchableSections(outline).map((section) => [
        section.id,
        readCheckbox(body, `section_${section.id}`),
      ]),
    ),
  };
}

export function registerAdminManuscriptRoutes(
  admin: FastifyInstance,
  context: ResolvedContext,
): void {
  const { config, pool, storage } = context;

  admin.get('/admin/manuscripts', async (request, reply) => {
    return renderPage(
      config,
      request,
      reply,
      'admin/manuscripts/index',
      { manuscripts: await listManuscripts(pool, request.viewer) },
      { noindex: true, flash: flashFor(request) },
    );
  });

  admin.get('/admin/manuscripts/new', async (request, reply) => {
    return renderPage(
      config,
      request,
      reply,
      'admin/manuscripts/form',
      {
        mode: 'create',
        action: '/admin/manuscripts',
        values: { visibility: 'private', noindex: false, numberSections: true },
        errors: [],
      },
      { noindex: true },
    );
  });

  admin.post('/admin/manuscripts', async (request, reply) => {
    const { input, errors } = readManuscriptForm(request.body);
    if (errors.length > 0) {
      return renderPage(
        config,
        request,
        reply,
        'admin/manuscripts/form',
        {
          mode: 'create',
          action: '/admin/manuscripts',
          values: { ...input, ...input.partTexts },
          errors,
        },
        { status: 400, noindex: true },
      );
    }

    const id = await createManuscript(pool, input);
    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.create',
        itemId: id,
        detail: { kind: 'manuscript', title: input.title },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(`/admin/manuscripts/${id}/outline?msg=manuscript_created`);
  });

  admin.get('/admin/manuscripts/:id/edit', async (request, reply) => {
    const id = parseId(request);
    const manuscript = await findManuscriptById(pool, id, request.viewer);
    if (manuscript === null) throw notFound(`manuscript ${id}`);

    return renderPage(
      config,
      request,
      reply,
      'admin/manuscripts/form',
      {
        mode: 'edit',
        action: `/admin/manuscripts/${id}`,
        manuscript,
        values: {
          ...manuscript,
          ...Object.fromEntries(
            (await listParts(pool, manuscript)).map((record) => [record.part, record.body]),
          ),
        },
        errors: [],
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  admin.post('/admin/manuscripts/:id', async (request, reply) => {
    const id = parseId(request);
    const { input, errors } = readManuscriptForm(request.body);

    if (errors.length > 0) {
      const manuscript = await findManuscriptById(pool, id, request.viewer);
      if (manuscript === null) throw notFound(`manuscript ${id}`);
      return renderPage(
        config,
        request,
        reply,
        'admin/manuscripts/form',
        {
          mode: 'edit',
          action: `/admin/manuscripts/${id}`,
          manuscript,
          values: { ...input, ...input.partTexts },
          errors,
        },
        { status: 400, noindex: true },
      );
    }

    if (!(await updateManuscript(pool, id, input))) throw notFound(`manuscript ${id}`);
    return reply.redirect(`/admin/manuscripts/${id}/edit?msg=manuscript_updated`);
  });

  admin.post('/admin/manuscripts/:id/delete', async (request, reply) => {
    const id = parseId(request);
    if (!(await deleteManuscript(pool, id))) throw notFound(`manuscript ${id}`);
    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.delete',
        itemId: id,
        detail: { kind: 'manuscript' },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect('/admin/manuscripts?msg=manuscript_deleted');
  });

  // --- Outline -------------------------------------------------------------

  admin.get('/admin/manuscripts/:id/outline', async (request, reply) => {
    const id = parseId(request);
    const manuscript = await findManuscriptById(pool, id, request.viewer);
    if (manuscript === null) throw notFound(`manuscript ${id}`);

    const sections = await listSections(pool, id, request.viewer);
    const outline = await describeOutline(pool, request.viewer, sections);

    return renderPage(
      config,
      request,
      reply,
      'admin/manuscripts/outline',
      {
        manuscript,
        outline: outline.map((piece) => ({
          ...piece,
          editHref: editorHref(piece.kind, piece.itemId),
        })),
        roleLabels: ROLE_LABELS,
        statusLabels: STATUS_LABELS,
        openMarks: outline.reduce((total, piece) => total + piece.marks, 0),
        roles: SECTION_ROLES,
        unplaced: await listUnplaced(pool, request.viewer, id),
        maxNameLength: MAX_REVISION_NAME,
        builds: (await listBuilds(pool, id)).map((build) => ({
          ...build,
          label: buildLabel(build),
          leftOut:
            build.choices === null || build.choices.chapter !== null
              ? []
              : [
                  ...PARTS.filter((part) => !build.choices!.parts.includes(part)).map(
                    (part) => PART_LABELS[part],
                  ),
                  ...build.choices.sectionsLeftOut,
                ],
        })),
        outputs: BUILD_FORMATS.flatMap((format) =>
          format === 'pdf'
            ? [
                { value: 'pdf', label: buildLabel({ format, layout: 'reading' }) },
                { value: 'pdf-editing', label: buildLabel({ format, layout: 'editing' }) },
              ]
            : [{ value: format, label: buildLabel({ format, layout: 'reading' }) }],
        ),
        parts: (await listParts(pool, manuscript)).map((record) => ({
          ...record,
          label: PART_LABELS[record.part],
          state: partState(record, manuscript),
        })),
        switchable: switchableSections(sections),
        chapters: sections.filter((section) => section.depth === 0),
        wordCount: sections.reduce((total, section) => total + section.wordCount, 0),
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  /** Back to the outline, at the piece that was changed. */
  const outlineAt = (id: number, code: string, sectionId?: number): string =>
    `/admin/manuscripts/${id}/outline?msg=${code}${sectionId === undefined ? '' : `#piece-${sectionId}`}`;

  /** The piece it was dropped in front of, or null for the end. */
  const readBefore = (body: unknown): number | null => {
    const before = readInteger(body, 'before', 0);
    return before > 0 ? before : null;
  };

  admin.post('/admin/manuscripts/:id/sections', async (request, reply) => {
    const id = parseId(request);
    const itemId = readInteger(request.body, 'itemId', 0);
    const role = readString(request.body, 'role');

    if (itemId <= 0) return reply.redirect(outlineAt(id, 'section_unknown'));

    const outcome = await addPiece(pool, id, itemId, {
      before: readBefore(request.body),
      depth: readInteger(request.body, 'depth', 0),
      role: isSectionRole(role) ? role : 'body',
    });

    if (!outcome.ok) {
      const code = outcome.reason === 'already_present' ? 'section_duplicate' : 'section_unknown';
      return reply.redirect(outlineAt(id, code));
    }
    return reply.redirect(outlineAt(id, 'section_added', outcome.sectionId));
  });

  admin.post('/admin/manuscripts/:id/sections/:sectionId', async (request, reply) => {
    const id = parseId(request);
    const sectionId = parseId(request, 'sectionId');
    const role = readString(request.body, 'role');

    const changed = await changePiece(pool, id, sectionId, {
      role: isSectionRole(role) ? role : undefined,
      titleOverride: readString(request.body, 'titleOverride'),
      wordTarget: readWordTarget(request.body),
    });
    if (!changed) throw notFound(`section ${sectionId}`);
    return reply.redirect(outlineAt(id, 'section_updated', sectionId));
  });

  /**
   * An arrow sends a step. Dragging sends the piece it was dropped in front of
   * and a depth. Either way the sections of what is moved come along.
   */
  admin.post('/admin/manuscripts/:id/sections/:sectionId/move', async (request, reply) => {
    const id = parseId(request);
    const sectionId = parseId(request, 'sectionId');
    const direction = readString(request.body, 'direction');
    const step = STEPS.find((known) => known === direction);

    const outcome: MoveOutcome =
      step === undefined
        ? await moveBranch(pool, id, sectionId, {
            before: readBefore(request.body),
            depth: readInteger(request.body, 'depth', 0),
          })
        : await stepBranch(pool, id, sectionId, step);
    if (outcome === 'unknown_section') throw notFound(`section ${sectionId}`);
    const codes = {
      moved: 'section_moved',
      unchanged: 'section_not_moved',
      too_deep: 'section_too_deep',
    } as const;
    return reply.redirect(outlineAt(id, codes[outcome], sectionId));
  });

  admin.post('/admin/manuscripts/:id/sections/:sectionId/delete', async (request, reply) => {
    const id = parseId(request);
    const sectionId = parseId(request, 'sectionId');
    if (!(await removePiece(pool, id, sectionId))) throw notFound(`section ${sectionId}`);
    return reply.redirect(outlineAt(id, 'section_removed'));
  });

  admin.post('/admin/manuscripts/:id/version-name', async (request, reply) => {
    const id = parseId(request);
    if ((await findManuscriptById(pool, id, request.viewer)) === null) {
      throw notFound(`manuscript ${id}`);
    }
    const named = await nameWholeManuscript(pool, id, readString(request.body, 'name'));
    return reply.redirect(outlineAt(id, named > 0 ? 'versions_named' : 'version_name_missing'));
  });

  // --- Compilation ---------------------------------------------------------

  // --- Front and back matter -----------------------------------------------

  /** The usual choice of parts, which every export starts from. */
  admin.post('/admin/manuscripts/:id/parts', async (request, reply) => {
    const id = parseId(request);
    if ((await findManuscriptById(pool, id, request.viewer)) === null) {
      throw notFound(`manuscript ${id}`);
    }
    const switches = readSwitches(request.body, await listSections(pool, id, request.viewer));
    await withTransaction(pool, (connection) =>
      saveSwitches(connection, id, switches.parts, switches.sections),
    );
    return reply.redirect(`/admin/manuscripts/${id}/outline?msg=parts_saved`);
  });

  /** A private first draft of an appendix, made from the records. */
  admin.post('/admin/manuscripts/:id/appendix', async (request, reply) => {
    const id = parseId(request);
    if ((await findManuscriptById(pool, id, request.viewer)) === null) {
      throw notFound(`manuscript ${id}`);
    }
    const start = readString(request.body, 'from');
    if (!isAppendixStart(start)) throw badRequest('Unknown starting point.');

    const outcome = await startAppendix(pool, id, start, request.viewer);
    if (!outcome.ok) {
      return reply.redirect(`/admin/manuscripts/${id}/outline?msg=appendix_no_records`);
    }
    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.create',
        itemId: outcome.essayId,
        detail: { kind: 'essay', appendixFrom: start, manuscriptId: id },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(`/admin/manuscripts/${id}/outline?msg=appendix_started`);
  });

  admin.post('/admin/manuscripts/:id/build', async (request, reply) => {
    const id = parseId(request);
    const manuscript = await findManuscriptById(pool, id, request.viewer);
    if (manuscript === null) throw notFound(`manuscript ${id}`);

    const [format, version] = readString(request.body, 'format').split('-');
    const layout = version ?? 'reading';
    const audience = readString(request.body, 'audience');
    if (!isBuildFormat(format)) throw badRequest('Unknown output format.');
    if (!isBuildAudience(audience)) throw badRequest('Unknown audience.');
    // A committee copy is asked for on the final check, not here.
    if (!isBuildLayout(layout) || layout === 'committee') throw badRequest('Unknown version.');
    if (layout === 'editing' && (format !== 'pdf' || audience !== 'admin')) {
      return reply.redirect(`/admin/manuscripts/${id}/outline?msg=build_editing_private`);
    }

    const chapterId = readInteger(request.body, 'chapter', 0);
    // Only a form that showed the switches says anything about them.
    const switches = readCheckbox(request.body, 'choosing')
      ? readSwitches(request.body, await listSections(pool, id, request.viewer))
      : null;

    let result;
    try {
      result = await requestBuild(pool, config, storage, manuscript, {
        format,
        layout,
        audience,
        requestedBy: request.viewer.kind === 'admin' ? request.viewer.userId : null,
        ...(chapterId > 0 ? { chapterId } : {}),
        ...(switches === null
          ? {}
          : {
              parts: switches.parts,
              sectionsOff: new Set(
                [...switches.sections].filter(([, isOn]) => !isOn).map(([section]) => section),
              ),
            }),
      });
    } catch (error) {
      if (!(error instanceof UnknownChapterError)) throw error;
      return reply.redirect(`/admin/manuscripts/${id}/outline?msg=build_unknown_chapter`);
    }

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.update',
        itemId: id,
        detail: {
          kind: 'manuscript.build',
          buildId: result.buildId,
          format,
          layout,
          audience,
          sections: result.sectionCount,
          withheldCitations: result.withheldCitations,
        },
        ip: request.ip,
      },
      request.log,
    );

    return reply.redirect(`/admin/manuscripts/${id}/outline?msg=build_queued`);
  });

  // --- Publishing a download -----------------------------------------------

  /**
   * Offers one build as the manuscript's public download.
   *
   * Compiling never makes anything downloadable; this is the separate,
   * deliberate act that does, and `publishBuild` is where every condition for
   * it lives. The handler's only job is to turn a refusal into a message the
   * operator can act on -- there is no check here that is not also there,
   * because a rule in a route is a rule with a second copy.
   */
  admin.post('/admin/manuscripts/:id/builds/:buildId/publish', async (request, reply) => {
    const id = parseId(request);
    const buildId = parseId(request, 'buildId');

    const build = await findBuild(pool, buildId);
    if (build === null || build.manuscriptItemId !== id) throw notFound(`build ${buildId}`);

    const outcome = await publishBuild(
      pool,
      buildId,
      request.viewer.kind === 'admin' ? request.viewer.userId : null,
    );

    if (!outcome.ok) {
      return reply.redirect(`/admin/manuscripts/${id}/outline?msg=build_${outcome.reason}`);
    }

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'build.publish',
        itemId: id,
        detail: {
          buildId,
          format: build.format,
          audience: build.audience,
          items: build.itemCount,
        },
        ip: request.ip,
      },
      request.log,
    );

    return reply.redirect(`/admin/manuscripts/${id}/outline?msg=build_published`);
  });

  /** Withdraws the public download. Takes effect on the next request. */
  admin.post('/admin/manuscripts/:id/builds/:buildId/withdraw', async (request, reply) => {
    const id = parseId(request);
    const buildId = parseId(request, 'buildId');

    const build = await findBuild(pool, buildId);
    if (build === null || build.manuscriptItemId !== id) throw notFound(`build ${buildId}`);

    if (await withdrawBuild(pool, buildId)) {
      await recordAudit(
        pool,
        {
          actor: actorId(request),
          action: 'build.withdraw',
          itemId: id,
          detail: { buildId },
          ip: request.ip,
        },
        request.log,
      );
    }

    return reply.redirect(`/admin/manuscripts/${id}/outline?msg=build_withdrawn`);
  });

  /**
   * Downloads a compiled document as its administrator.
   *
   * This is the route for every build, published or not, and it is inside the
   * authenticated admin scope. The public download is a separate route with a
   * separate set of conditions; nothing an administrator can reach here is
   * reachable there by virtue of having been reached here.
   */
  admin.get('/admin/manuscripts/:id/builds/:buildId/download', async (request, reply) => {
    const id = parseId(request);
    const buildId = parseId(request, 'buildId');

    const build = await findBuild(pool, buildId);
    if (build === null || build.manuscriptItemId !== id) throw notFound(`build ${buildId}`);
    if (build.state !== 'succeeded' || build.fileObjectId === null) {
      throw notFound(`build ${buildId} has no output`);
    }

    const manuscript = await findManuscriptById(pool, id, request.viewer);
    if (manuscript === null) throw notFound(`manuscript ${id}`);

    const file = await findFileObject(pool, build.fileObjectId);
    if (file === null) throw notFound(`build ${buildId} output is missing`);

    let bytes;
    try {
      bytes = await storage.openRead(file.storageKey);
    } catch (error) {
      if (error instanceof StorageObjectNotFoundError) {
        throw notFound(`build ${buildId} output is missing from storage`);
      }
      throw error;
    }

    const media = BUILD_MEDIA[build.format];
    const filename = buildFilename(manuscript, build);

    return (
      reply
        .type(media.mimeType)
        // attachment, not inline: an HTML build rendered in place would run in
        // this origin, and a compiled document is meant to be saved anyway.
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(bytes)
    );
  });
}
