/**
 * The first page of the administration area.
 *
 * It answers three questions before anything else: where was I, what is
 * waiting for me, and how far has the dissertation come. While there is little
 * in the application, it says where to begin instead.
 */
import type { FastifyInstance } from 'fastify';
import type { ResolvedContext } from '../http/server.js';
import { renderPage } from '../http/context.js';
import {
  agoLabel,
  countHoldings,
  countWaitingImports,
  countWaitingTexts,
  findFailedSync,
  listCommentedPieces,
  listEndingShares,
  listFailedBuilds,
  listManuscriptProgress,
  listRecentPieces,
  listUnsavedDrafts,
  untilLabel,
  type Holdings,
  type ManuscriptProgress,
  type RecentPiece,
} from '../content/dashboard.js';
import { countOpenMarks } from '../content/writing-marks.js';
import { STATUS_LABELS } from './admin-manuscripts.js';
import { editorHref, flashFor } from './form.js';

interface Attention {
  text: string;
  href: string;
  /** What went wrong, in the words of whatever failed. */
  detail?: string | null;
}

function many(amount: number, one: string, more: string): string {
  return `${amount} ${amount === 1 ? one : more}`;
}

function number(value: number): string {
  return value.toLocaleString('en-US');
}

function words(value: number): string {
  return `${number(value)} ${value === 1 ? 'word' : 'words'}`;
}

/** `named` when there is more than one manuscript, so which one is worth saying. */
function pieceFacts(piece: RecentPiece, named: boolean): string {
  const place = named && piece.manuscriptTitle !== null ? ` In “${piece.manuscriptTitle}”.` : '';
  const unsaved = piece.hasDraft ? ' Has changes not saved as a version.' : '';
  return (
    `${STATUS_LABELS[piece.status]}, ${words(piece.wordCount)}. ` +
    `Edited ${agoLabel(piece.workedOn)}.${place}${unsaved}`
  );
}

function progressFacts(manuscript: ManuscriptProgress) {
  const { target } = manuscript;
  return {
    id: manuscript.id,
    title: manuscript.title,
    pieces: manuscript.pieces,
    facts:
      `${words(manuscript.words)} in ${many(manuscript.pieces, 'piece', 'pieces')}, ` +
      `${manuscript.finished} final.`,
    target:
      target === null
        ? null
        : {
            wanted: target.wanted,
            shown: Math.min(target.written, target.wanted),
            facts:
              `${number(target.written)} of ${words(target.wanted)}, ` +
              'counting the pieces you set a length for.',
          },
  };
}

const HOLDINGS: readonly { kind: keyof Holdings; path: string; one: string; more: string }[] = [
  { kind: 'source', path: 'sources', one: 'Source', more: 'Sources' },
  { kind: 'person', path: 'people', one: 'Person', more: 'People' },
  { kind: 'organization', path: 'organizations', one: 'Organization', more: 'Organizations' },
  { kind: 'place', path: 'places', one: 'Place', more: 'Places' },
  { kind: 'event', path: 'events', one: 'Event', more: 'Events' },
  { kind: 'artifact', path: 'artifacts', one: 'Artifact', more: 'Artifacts' },
];

export function registerAdminDashboardRoutes(
  admin: FastifyInstance,
  context: ResolvedContext,
): void {
  const { config, pool } = context;

  admin.get('/admin', async (request, reply) => {
    const { viewer } = request;
    const [
      pieces,
      marks,
      commented,
      documents,
      texts,
      manuscripts,
      holdings,
      drafts,
      builds,
      shares,
      sync,
    ] = await Promise.all([
      listRecentPieces(pool, viewer),
      countOpenMarks(pool, viewer),
      listCommentedPieces(pool, viewer),
      countWaitingImports(pool, viewer),
      countWaitingTexts(pool, viewer),
      listManuscriptProgress(pool, viewer),
      countHoldings(pool, viewer),
      listUnsavedDrafts(pool, viewer),
      listFailedBuilds(pool, viewer),
      listEndingShares(pool, viewer),
      findFailedSync(pool, viewer),
    ]);

    const attention: Attention[] = [];
    for (const build of builds) {
      attention.push({
        text: `The document of “${build.title}” could not be made`,
        href: `/admin/manuscripts/${build.id}/outline#compile`,
      });
    }
    for (const share of shares) {
      attention.push({
        text:
          `The review link to “${share.title}”${share.label === null ? '' : ` for ${share.label}`} ` +
          `ends ${untilLabel(share.expiresAt)}`,
        href: `${editorHref('essay', share.essayId)}#shares`,
      });
    }
    // The recent pieces above say this for themselves.
    for (const draft of drafts.filter(({ id }) => !pieces.some((piece) => piece.id === id))) {
      attention.push({
        text: `“${draft.title}” has changes not saved as a version`,
        href: editorHref('essay', draft.id),
      });
    }
    if (sync !== null) {
      attention.push({
        text: 'The last Zotero sync failed',
        href: '/admin/sources',
        detail: sync.error,
      });
    }
    if (marks['source-needed'] > 0) {
      attention.push({
        text: many(marks['source-needed'], 'passage needs a source', 'passages need a source'),
        href: '/admin/to-finish?kind=source-needed',
      });
    }
    for (const piece of commented) {
      attention.push({
        text: `${many(piece.comments, 'comment', 'comments')} to answer on “${piece.title}”`,
        href: `${editorHref('essay', piece.id)}#comments`,
      });
    }
    if (marks['come-back'] > 0) {
      attention.push({
        text: `${many(marks['come-back'], 'passage', 'passages')} to come back to`,
        href: '/admin/to-finish?kind=come-back',
      });
    }
    if (marks['re-edit'] > 0) {
      attention.push({
        text: `${many(marks['re-edit'], 'passage', 'passages')} to edit again`,
        href: '/admin/to-finish?kind=re-edit',
      });
    }
    if (documents.ready > 0) {
      attention.push({
        text: `${many(documents.ready, 'Word document', 'Word documents')} to review`,
        href: '/admin/imports',
      });
    }
    if (texts.ready > 0) {
      attention.push({
        text: `${many(texts.ready, 'text of a source', 'texts of sources')} to review`,
        href: '/admin/source-texts',
      });
    }
    if (documents.failed > 0) {
      attention.push({
        text: `${many(documents.failed, 'Word document', 'Word documents')} could not be read`,
        href: '/admin/imports',
      });
    }
    if (texts.failed > 0) {
      attention.push({
        text: `${many(texts.failed, 'text of a source', 'texts of sources')} could not be read`,
        href: '/admin/source-texts',
      });
    }

    const steps = {
      writing: holdings.essay > 0,
      sources: holdings.source > 0,
      outline: manuscripts.some((manuscript) => manuscript.pieces > 0),
    };

    return renderPage(
      config,
      request,
      reply,
      'admin/dashboard',
      {
        pieces: pieces.map((piece) => ({
          title: piece.title,
          href: editorHref('essay', piece.id),
          facts: pieceFacts(piece, manuscripts.length > 1),
        })),
        attention,
        manuscripts: manuscripts.map(progressFacts),
        steps: steps.writing && steps.sources && steps.outline ? null : steps,
        holdings: HOLDINGS.map(({ kind, path, one, more }) => ({
          count: number(holdings[kind]),
          label: holdings[kind] === 1 ? one : more,
          href: `/admin/${path}`,
          addHref: `/admin/${path}/new`,
          addLabel: `Add ${one.toLowerCase()}`,
        })),
      },
      { noindex: true, flash: flashFor(request) },
    );
  });
}
