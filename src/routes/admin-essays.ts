/**
 * Admin routes for essays: the editor, the reference picker and the preview.
 *
 * The preview renders through the same pipeline the published page uses, so
 * what the operator checks is what visitors get -- including citations and
 * how a reference to something still private will appear.
 */
import { agoLabel } from '../content/dashboard.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../http/server.js';
import {
  MAX_REVISION_NAME,
  listRevisionNames,
  nameRevision,
  removeRevisionName,
} from '../content/revision-names.js';
import { renderPage } from '../http/context.js';
import { badRequest, notFound } from '../http/errors.js';
import { isVisibility } from '../content/visibility.js';
import {
  ESSAY_STATUSES,
  EssayConflictError,
  countEssayRevisions,
  createEssay,
  deleteEssay,
  findEssayById,
  findEssayRevision,
  findPreviousRevision,
  highestRevisionNumber,
  isEssayStatus,
  listEssayRevisions,
  listEssays,
  setEssayVisibility,
  updateEssay,
  type EssayInput,
  type EssayRecord,
  type SaveExpectation,
} from '../content/essays.js';
import { discardDraft, findDraft, saveDraft } from '../content/drafts.js';
import { collapseUnchanged, diffLines } from '../content/diff.js';
import { renderProse } from '../content/markdown.js';
import {
  parseReferences,
  referenceKey,
  targetKind,
  REFERENCE_KINDS,
} from '../content/references.js';
import { resolveForRender, resolveProse } from '../content/render-context.js';
import { searchAllEntities } from '../content/entities.js';
import { listPlacementsOf } from '../content/manuscripts.js';
import { SHOWN, loadSectionMaterial } from '../content/section-material.js';
import { MARK_KINDS, MARK_LABELS, isMarkCode, parseMarks } from '../content/marks.js';
import {
  MAX_MARK_NOTE,
  countOpenMarks,
  findMarkNotes,
  listOpenMarks,
  saveMarkNote,
  type OpenMark,
} from '../content/writing-marks.js';
import { POSITION_LABELS } from '../content/claims.js';
import { recordAudit } from '../content/audit.js';
import {
  countUnresolvedComments,
  issueShare,
  listShareComments,
  listShares,
  revokeShare,
  setCommentResolved,
  DEFAULT_EXPIRY_DAYS,
  MAX_EXPIRY_DAYS,
  MIN_EXPIRY_DAYS,
} from '../content/sharing.js';
import {
  actorId,
  editorHref,
  filterQuery,
  flashFor,
  parseId,
  readCheckbox,
  readInteger,
  readLanguage,
  readString,
} from './form.js';

function readEssayForm(body: unknown): { input: EssayInput; errors: string[] } {
  const errors: string[] = [];

  const title = readString(body, 'title').trim();
  if (title === '') errors.push('A title is required.');
  if (title.length > 500) errors.push('The title is too long (500 characters maximum).');

  const statusRaw = readString(body, 'status') || 'draft';
  if (!isEssayStatus(statusRaw)) errors.push('Choose a status.');

  const visibilityRaw = readString(body, 'visibility') || 'private';

  return {
    input: {
      title,
      titleOriginal: readString(body, 'titleOriginal'),
      language: readLanguage(body, 'language', errors),
      summary: readString(body, 'summary'),
      visibility: isVisibility(visibilityRaw) ? visibilityRaw : 'private',
      noindex: readCheckbox(body, 'noindex'),
      // Browsers submit a textarea with CRLF. One spelling is stored, so the
      // history compares text rather than line endings.
      bodyMarkdown: readString(body, 'bodyMarkdown').replace(/\r\n/g, '\n'),
      status: isEssayStatus(statusRaw) ? statusRaw : 'draft',
    },
    errors,
  };
}

/**
 * What the submitting window was looking at, or undefined when it did not say.
 *
 * A form without the fields is one rendered before they existed, or a script
 * posting the essay fields alone. It saves as it always did.
 */
function readExpectation(body: unknown): SaveExpectation | undefined {
  if (readString(body, 'baseRevision') === '') return undefined;
  return {
    revision: readInteger(body, 'baseRevision', -1),
    draftVersion: readInteger(body, 'draftVersion', 0),
  };
}

export function registerAdminEssayRoutes(admin: FastifyInstance, context: AppContext): void {
  const { config, pool } = context;

  admin.get('/admin/essays', async (request, reply) => {
    const query = request.query as { q?: string; visibility?: string; page?: string };
    const pageNumber = Math.max(Number(query.page ?? '1') || 1, 1);
    const perPage = 25;
    const visibility = isVisibility(query.visibility) ? query.visibility : undefined;

    const result = await listEssays(pool, request.viewer, {
      search: query.q,
      visibility,
      limit: perPage,
      offset: (pageNumber - 1) * perPage,
    });

    return renderPage(
      config,
      request,
      reply,
      'admin/essays/index',
      {
        essays: result.items,
        total: result.total,
        page: pageNumber,
        pageCount: Math.max(Math.ceil(result.total / perPage), 1),
        search: query.q ?? '',
        visibilityFilter: visibility ?? '',
        filterQuery: filterQuery({ q: query.q, visibility }),
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  admin.get('/admin/essays/new', async (request, reply) => {
    return renderPage(
      config,
      request,
      reply,
      'admin/essays/form',
      {
        mode: 'create',
        action: '/admin/essays',
        statuses: ESSAY_STATUSES,
        values: { visibility: 'private', status: 'draft', noindex: false },
        errors: [],
      },
      { noindex: true },
    );
  });

  admin.post('/admin/essays', async (request, reply) => {
    const { input, errors } = readEssayForm(request.body);
    if (errors.length > 0) {
      return renderPage(
        config,
        request,
        reply,
        'admin/essays/form',
        {
          mode: 'create',
          action: '/admin/essays',
          statuses: ESSAY_STATUSES,
          values: input,
          errors,
        },
        { status: 400, noindex: true },
      );
    }

    const result = await createEssay(pool, input);
    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.create',
        itemId: result.id,
        detail: { kind: 'essay', title: input.title, mentions: result.references.mentions },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(`/admin/essays/${result.id}/edit?msg=essay_created`);
  });

  /** What the editor shows: the submitted values, or the saved ones. */
  interface EditorState {
    values: EssayRecord | EssayInput;
    expectation: SaveExpectation;
    /** Set when the text shown is an autosaved copy rather than the saved one. */
    workingCopy?: { updatedAt: Date; outdated: boolean } | undefined;
    errors?: string[];
    status?: number;
  }

  async function renderEditor(
    request: FastifyRequest,
    reply: FastifyReply,
    essay: EssayRecord,
    state: EditorState,
  ): Promise<void> {
    const { id } = essay;
    const body = state.values.bodyMarkdown;
    const targets = await resolveForRender(pool, body, request.viewer);
    const references = parseReferences(body);

    // Warn about references that point at nothing, and about citations to
    // sources that are still private -- both would surprise the operator
    // after publishing, when it is too late to notice quietly.
    const unresolved = references
      .filter((reference) => !targets.has(referenceKey(reference.kind, reference.slug)))
      .map((reference) => `${targetKind(reference.kind)}:${reference.slug}`);

    const privateCitations = references
      .filter((reference) => reference.kind === 'cite')
      .map((reference) => targets.get(referenceKey(reference.kind, reference.slug)))
      .filter((target) => target !== undefined && target.visible === false)
      .map((target) => target!.title);

    return renderPage(
      config,
      request,
      reply,
      'admin/essays/form',
      {
        mode: 'edit',
        action: `/admin/essays/${id}`,
        essay,
        statuses: ESSAY_STATUSES,
        values: state.values,
        errors: state.errors ?? [],
        baseRevision: state.expectation.revision,
        draftVersion: state.expectation.draftVersion,
        workingCopy:
          state.workingCopy === undefined
            ? null
            : { ...state.workingCopy, saved: agoLabel(state.workingCopy.updatedAt) },
        unresolved: [...new Set(unresolved)],
        privateCitations: [...new Set(privateCitations)],
        shown: SHOWN,
        positionLabels: POSITION_LABELS,
        material: await loadSectionMaterial(pool, request.viewer, { essayId: id, markdown: body }),
        placements: await listPlacementsOf(pool, id, request.viewer),
        shares: await listShares(pool, id),
        shareComments: await listShareComments(pool, id),
        unresolvedComments: await countUnresolvedComments(pool, id),
        defaultExpiryDays: DEFAULT_EXPIRY_DAYS,
        minExpiryDays: MIN_EXPIRY_DAYS,
        maxExpiryDays: MAX_EXPIRY_DAYS,
        // Shown once, immediately after issuing, and never again: the token is
        // stored hashed and cannot be recovered.
        issuedShareUrl: (request.query as { link?: string }).link ?? null,
        revisionCount: await countEssayRevisions(pool, id),
      },
      { status: state.status ?? 200, noindex: true, flash: flashFor(request) },
    );
  }

  admin.get('/admin/essays/:id/edit', async (request, reply) => {
    const id = parseId(request);
    // The number before the text. A save that lands between the two then costs
    // a needless question later; the other way round, an old text would carry
    // the new number and replace a version nobody was shown.
    const revision = await highestRevisionNumber(pool, id);
    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);
    const draft = await findDraft(pool, id);

    // Typing that was never saved as a version comes back by default. Opening
    // on the saved text instead would look like the work had been lost.
    if (draft !== null) {
      return renderEditor(request, reply, essay, {
        values: { ...essay, title: draft.title, bodyMarkdown: draft.bodyMarkdown },
        // The copy's own base, not the newest revision: if the essay was saved
        // elsewhere since, the save has to notice.
        expectation: { revision: draft.baseRevision, draftVersion: draft.version },
        workingCopy: { updatedAt: draft.updatedAt, outdated: draft.baseRevision !== revision },
      });
    }

    return renderEditor(request, reply, essay, {
      values: essay,
      expectation: { revision, draftVersion: 0 },
    });
  });

  admin.post('/admin/essays/:id', async (request, reply) => {
    const id = parseId(request);
    const { input, errors } = readEssayForm(request.body);
    const expected = readExpectation(request.body);

    if (errors.length > 0) {
      const essay = await findEssayById(pool, id, request.viewer);
      if (essay === null) throw notFound(`essay ${id}`);
      return renderEditor(request, reply, essay, {
        values: input,
        expectation: expected ?? {
          revision: await highestRevisionNumber(pool, id),
          draftVersion: 0,
        },
        errors,
        status: 400,
      });
    }

    let result;
    try {
      result = await updateEssay(pool, id, input, undefined, expected);
    } catch (error) {
      if (!(error instanceof EssayConflictError) || expected === undefined) throw error;
      return renderConflict(request, reply, id, input, expected, error.reason);
    }
    if (result === null) throw notFound(`essay ${id}`);

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.update',
        itemId: id,
        detail: {
          kind: 'essay',
          mentions: result.references.mentions,
          citations: result.references.citations,
        },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(`/admin/essays/${id}/edit?msg=essay_updated`);
  });

  /**
   * Both texts, side by side, when a save would have overwritten something the
   * operator had not seen.
   *
   * Nothing has been written at this point. The form carries the submitted text
   * back along with what the operator has now been shown, so saving again is
   * accepted -- unless something changed yet again in between.
   */
  async function renderConflict(
    request: FastifyRequest,
    reply: FastifyReply,
    id: number,
    input: EssayInput,
    expected: SaveExpectation,
    reason: EssayConflictError['reason'],
  ): Promise<void> {
    // The number before the text, as in the editor.
    const revision = await highestRevisionNumber(pool, id);
    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);
    const draft = reason === 'draft_elsewhere' ? await findDraft(pool, id) : null;

    const other = draft ?? essay;
    const diff = diffLines(other.bodyMarkdown, input.bodyMarkdown);

    return renderPage(
      config,
      request,
      reply,
      'admin/essays/conflict',
      {
        essay,
        reason,
        // A working copy holds no status, so there is none to compare.
        other: {
          title: other.title,
          updatedAt: other.updatedAt,
          status: draft === null ? essay.status : input.status,
        },
        values: input,
        // Only what is on this page counts as seen. If the essay was saved
        // elsewhere AND another window holds a working copy, the second is
        // still asked about after the first is settled.
        baseRevision: reason === 'saved_elsewhere' ? revision : expected.revision,
        draftVersion: draft?.version ?? expected.draftVersion,
        summary: diff.summary,
        hunks: collapseUnchanged(diff.lines),
      },
      { status: 409, noindex: true },
    );
  }

  // --- Working copy ----------------------------------------------------------

  /** Autosave. Called by the editor every few seconds while the text changes. */
  admin.post('/admin/essays/:id/draft', async (request, reply) => {
    const id = parseId(request);
    const result = await saveDraft(pool, id, {
      title: readString(request.body, 'title').slice(0, 500),
      bodyMarkdown: readString(request.body, 'bodyMarkdown').replace(/\r\n/g, '\n'),
      baseRevision: Math.max(readInteger(request.body, 'baseRevision', 0), 0),
      seenVersion: readInteger(request.body, 'draftVersion', 0),
    });

    if (result.outcome === 'not_found') throw notFound(`essay ${id}`);
    if (result.outcome === 'stale') {
      return reply.status(409).type('application/json').send({ saved: false, reason: 'stale' });
    }
    return reply.type('application/json').send({
      saved: true,
      version: result.version,
      savedAt: result.updatedAt.toISOString(),
      outdated: result.outdated,
    });
  });

  /** Everything still marked, across every piece. */
  admin.get('/admin/to-finish', async (request, reply) => {
    const { kind } = request.query as { kind?: unknown };
    const chosen = MARK_KINDS.find((option) => option === kind);
    const marks = await listOpenMarks(pool, request.viewer, chosen);

    const pieces: { title: string; editHref: string; marks: OpenMark[] }[] = [];
    let current = 0;
    for (const mark of marks) {
      if (mark.itemId !== current) {
        current = mark.itemId;
        pieces.push({
          title: mark.title,
          editHref: editorHref(mark.itemKind, mark.itemId),
          marks: [],
        });
      }
      pieces.at(-1)?.marks.push(mark);
    }

    return renderPage(
      config,
      request,
      reply,
      'admin/to-finish',
      {
        pieces,
        kinds: MARK_KINDS,
        labels: MARK_LABELS,
        chosen: chosen ?? '',
        counts: await countOpenMarks(pool, request.viewer),
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  /** The private note on one mark. Saved by itself, because it is not text. */
  admin.post('/admin/essays/:id/marks/:code', async (request, reply) => {
    const id = parseId(request);
    const { code } = request.params as { code: string };
    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null || !isMarkCode(code)) throw notFound(`mark on essay ${id}`);

    const note = readString(request.body, 'note');
    if (note.length > MAX_MARK_NOTE) throw badRequest('That note is too long.');
    await saveMarkNote(pool, id, code, note);
    return reply.type('application/json').send({ saved: true });
  });

  admin.post('/admin/essays/:id/draft/discard', async (request, reply) => {
    const id = parseId(request);
    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);

    const discarded = await discardDraft(pool, id, readInteger(request.body, 'draftVersion', 0));
    return reply.redirect(
      `/admin/essays/${id}/edit?msg=${discarded ? 'draft_discarded' : 'draft_changed'}`,
    );
  });

  admin.post('/admin/essays/:id/visibility', async (request, reply) => {
    const id = parseId(request);
    const requested = readString(request.body, 'visibility');
    if (!isVisibility(requested)) throw badRequest('Unknown visibility value.');

    if (!(await setEssayVisibility(pool, id, requested))) throw notFound(`essay ${id}`);
    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: requested === 'public' ? 'source.publish' : 'source.unpublish',
        itemId: id,
        detail: { kind: 'essay' },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(
      `/admin/essays?msg=${requested === 'public' ? 'entity_published' : 'entity_unpublished'}`,
    );
  });

  admin.post('/admin/essays/:id/delete', async (request, reply) => {
    const id = parseId(request);
    const outcome = await deleteEssay(pool, id);

    if (outcome === 'not_found') throw notFound(`essay ${id}`);
    if (outcome === 'referenced')
      return reply.redirect(`/admin/essays/${id}/edit?msg=entity_referenced`);

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.delete',
        itemId: id,
        detail: { kind: 'essay' },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect('/admin/essays?msg=essay_deleted');
  });

  // --- Share links ---------------------------------------------------------

  /**
   * Issues a link that lets one person read one unpublished chapter.
   *
   * The deliberate exception to the rule the rest of the application enforces,
   * so it is narrow on purpose: one essay, a mandatory expiry, revocable at
   * any time, and the token is shown exactly once because only its hash is
   * kept.
   */
  admin.post('/admin/essays/:id/shares', async (request, reply) => {
    const id = parseId(request);
    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);

    const issued = await issueShare(pool, {
      essayId: id,
      label: readString(request.body, 'label'),
      expiresInDays: readInteger(request.body, 'expiresInDays', DEFAULT_EXPIRY_DAYS),
    });

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.update',
        itemId: id,
        detail: {
          kind: 'essay',
          share: 'issued',
          shareId: issued.share.id,
          // The label, never the token.
          label: issued.share.label,
        },
        ip: request.ip,
      },
      request.log,
    );

    // The token travels back in the query string so the page can show it once.
    // It is already in the operator's browser history either way, which is why
    // the page says to copy it and move on.
    const url = `${config.PUBLIC_BASE_URL}/review/${issued.token}`;
    return reply.redirect(
      `/admin/essays/${id}/edit?msg=share_issued&link=${encodeURIComponent(url)}`,
    );
  });

  admin.post('/admin/essays/:id/shares/:shareId/revoke', async (request, reply) => {
    const id = parseId(request);
    const shareId = parseId(request, 'shareId');

    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);
    if (!(await revokeShare(pool, id, shareId))) throw notFound(`share ${shareId}`);

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.update',
        itemId: id,
        detail: { kind: 'essay', share: 'revoked', shareId },
        ip: request.ip,
      },
      request.log,
    );
    return reply.redirect(`/admin/essays/${id}/edit?msg=share_revoked`);
  });

  /** Marks a reviewer's comment dealt with, or puts it back. */
  admin.post('/admin/essays/:id/comments/:commentId/resolve', async (request, reply) => {
    const id = parseId(request);
    const commentId = parseId(request, 'commentId');

    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);

    const resolved = readString(request.body, 'resolved') !== 'false';
    if (!(await setCommentResolved(pool, id, commentId, resolved))) {
      throw notFound(`comment ${commentId}`);
    }

    return reply.redirect(
      `/admin/essays/${id}/edit?msg=${resolved ? 'comment_resolved' : 'comment_reopened'}`,
    );
  });

  // --- Revisions -----------------------------------------------------------

  /**
   * The history of one essay.
   *
   * `findEssayById` runs first and with the request's viewer, so a revision
   * listing is reachable only for an essay that viewer could already open.
   * The revision reads themselves take no viewer, and this is the check that
   * makes that safe.
   */
  admin.get('/admin/essays/:id/revisions', async (request, reply) => {
    const id = parseId(request);
    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);

    const revisions = await listEssayRevisions(pool, id);
    const names = await listRevisionNames(pool, id);

    return renderPage(
      config,
      request,
      reply,
      'admin/essays/revisions',
      {
        essay,
        revisions,
        names: Object.fromEntries(names),
        named: [...names].reverse().map(([number, given]) => ({ number, names: given })),
        maxNameLength: MAX_REVISION_NAME,
        // The newest revision is the current text, so there is nothing to
        // restore it to and the listing says so rather than offering a
        // button that would do nothing.
        currentRevision: revisions[0]?.revisionNumber ?? null,
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  /** One revision, compared against the one before it. */
  admin.get('/admin/essays/:id/revisions/:revision', async (request, reply) => {
    const id = parseId(request);
    const number = parseId(request, 'revision');

    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);

    const revision = await findEssayRevision(pool, id, number);
    if (revision === null) throw notFound(`essay ${id} revision ${number}`);

    const previous = await findPreviousRevision(pool, id, number);
    // The first revision has nothing before it, so it is shown whole rather
    // than as a diff against an empty document that would mark every line new.
    const diff = previous === null ? null : diffLines(previous.bodyMarkdown, revision.bodyMarkdown);

    return renderPage(
      config,
      request,
      reply,
      'admin/essays/revision',
      {
        essay,
        revision,
        names: (await listRevisionNames(pool, id)).get(number) ?? [],
        maxNameLength: MAX_REVISION_NAME,
        previous,
        summary: diff?.summary ?? null,
        hunks: diff === null ? null : collapseUnchanged(diff.lines),
        titleChanged: previous !== null && previous.title !== revision.title,
        statusChanged: previous !== null && previous.status !== revision.status,
        isCurrent: revision.revisionNumber === (await countEssayRevisions(pool, id)),
      },
      { noindex: true, flash: flashFor(request) },
    );
  });

  /** Gives a version a name, or takes one away. The version is not touched. */
  admin.post('/admin/essays/:id/revisions/:revision/name', async (request, reply) => {
    const id = parseId(request);
    const number = parseId(request, 'revision');
    if ((await findEssayById(pool, id, request.viewer)) === null) throw notFound(`essay ${id}`);
    if ((await findEssayRevision(pool, id, number)) === null) {
      throw notFound(`essay ${id} revision ${number}`);
    }

    const at = `/admin/essays/${id}/revisions/${number}`;
    const removed = readString(request.body, 'remove');
    if (removed !== '') {
      await removeRevisionName(pool, id, number, removed);
      return reply.redirect(`${at}?msg=version_name_removed`);
    }
    const named = await nameRevision(pool, id, number, readString(request.body, 'name'));
    return reply.redirect(`${at}?msg=${named ? 'version_named' : 'version_name_missing'}`);
  });

  /**
   * Restores an earlier revision.
   *
   * Deliberately an ordinary save: it goes through `updateEssay`, so
   * `rebuildReferences` runs over the restored prose and a *new* revision is
   * appended recording where the text came from. Nothing rewinds, and nothing
   * in the history is rewritten -- the mistake and its correction both stay.
   *
   * What is restored is the title, the body and the status. Visibility is not:
   * whether a piece of research is published is a decision about now, never a
   * property of old text, and silently republishing something by restoring a
   * revision is exactly the disclosure this application exists to prevent.
   */
  admin.post('/admin/essays/:id/revisions/:revision/restore', async (request, reply) => {
    const id = parseId(request);
    const number = parseId(request, 'revision');

    const essay = await findEssayById(pool, id, request.viewer);
    if (essay === null) throw notFound(`essay ${id}`);

    const revision = await findEssayRevision(pool, id, number);
    if (revision === null) throw notFound(`essay ${id} revision ${number}`);

    const input: EssayInput = {
      title: revision.title,
      bodyMarkdown: revision.bodyMarkdown,
      status: revision.status,
      // Carried from the essay as it stands, not from the revision.
      titleOriginal: essay.titleOriginal ?? '',
      language: essay.language ?? '',
      summary: essay.summary ?? '',
      visibility: essay.visibility,
      noindex: essay.noindex,
    };

    const result = await updateEssay(pool, id, input, {
      source: 'restore',
      restoredFrom: number,
    });
    if (result === null) throw notFound(`essay ${id}`);

    await recordAudit(
      pool,
      {
        actor: actorId(request),
        action: 'source.update',
        itemId: id,
        detail: {
          kind: 'essay',
          restoredFrom: number,
          mentions: result.references.mentions,
          citations: result.references.citations,
        },
        ip: request.ip,
      },
      request.log,
    );

    return reply.redirect(`/admin/essays/${id}/edit?msg=essay_restored`);
  });

  // --- Editor support ------------------------------------------------------

  /**
   * Type-ahead for the reference picker.
   *
   * Returns the reference text to insert, so the client never has to know how
   * the syntax is spelled -- one definition, in `formatReference`.
   */
  admin.get('/admin/reference-search', async (request, reply) => {
    const query = request.query as { q?: string; kind?: string };
    const term = (query.q ?? '').trim();
    const requested = (query.kind ?? '').trim();

    const kinds =
      requested === '' || requested === 'all'
        ? ['person', 'organization', 'place', 'event', 'artifact', 'source', 'essay']
        : REFERENCE_KINDS.includes(requested as never)
          ? [targetKind(requested as never)]
          : [];

    const results = await searchAllEntities(pool, request.viewer, term, kinds, 20);

    return reply.type('application/json').send({
      results: results.map((item) => ({
        kind: item.kind,
        slug: item.slug,
        title: item.title,
        byline: item.byline,
        visibility: item.visibility,
        // 'cite' rather than 'source' for sources: a source referenced in
        // prose is a citation.
        reference: item.kind === 'source' ? `cite:${item.slug}` : `${item.kind}:${item.slug}`,
      })),
    });
  });

  /** Renders a body through the published pipeline, for the preview pane. */
  admin.post('/admin/essays/preview', async (request, reply) => {
    const markdown = readString(request.body, 'bodyMarkdown');
    if (markdown.length > 2_000_000) throw badRequest('That body is too long to preview.');

    // Resolved the same way the published page resolves it, which is the whole
    // point of the preview: one that showed an event the published page
    // withholds would be worse than none.
    const { targets, timelines } = await resolveProse(pool, markdown, request.viewer);
    const rendered = renderProse(markdown, {
      targets,
      viewer: request.viewer,
      timelines,
    });

    return reply.type('application/json').send({
      html: rendered.html,
      footnotes: rendered.footnotes,
      bibliography: rendered.bibliography,
      // What the writing page cannot know from the text alone: what a link
      // without wording is called, and which cited sources do not exist.
      titles: Object.fromEntries([...targets].map(([key, target]) => [key, target.title])),
      missing: [
        ...new Set(
          parseReferences(markdown)
            .filter(
              ({ kind, slug }) =>
                kind === 'cite' && targets.get(referenceKey(kind, slug)) === undefined,
            )
            .map(({ slug }) => slug),
        ),
      ],
      // The footnotes each timeline adds, which move the numbers after it.
      timelineNotes: rendered.timelineNotes,
      // Looked up by the codes in this text, so a passage pasted from another
      // chapter arrives with its notes before it has been saved here.
      markNotes: await findMarkNotes(
        pool,
        parseMarks(markdown).map((mark) => mark.code),
      ),
    });
  });
}
