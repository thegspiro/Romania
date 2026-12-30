/**
 * The dashboard's "Needs attention" list: each entry appears when there is
 * something to do and goes away when it has been done, and the page links to
 * where it is done.
 */
import { describe, expect, it, beforeAll, beforeEach, afterAll } from 'vitest';
import { execute } from '../../src/db/pool.js';
import { nothingNeedsAttention, readAttention } from '../../src/content/attention.js';
import { saveDraft } from '../../src/content/drafts.js';
import { updateEssay } from '../../src/content/essays.js';
import { addShareComment, issueShare, revokeShare } from '../../src/content/sharing.js';
import { adminViewer, ANONYMOUS } from '../../src/content/visibility.js';
import {
  createHarness,
  databaseAvailable,
  getPage,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEssay, makeManuscript } from './fixtures.js';

const available = await databaseAvailable();

describe.skipIf(!available)('what needs attention', () => {
  let harness: Harness;
  let admin: Map<string, string>;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
  });

  const viewer = (): ReturnType<typeof adminViewer> => adminViewer(harness.userId);

  async function build(manuscriptId: number, state: string): Promise<number> {
    const result = await execute(
      harness.pool,
      `INSERT INTO manuscript_build (manuscript_item_id, format, audience, state)
       VALUES (?, 'pdf', 'admin', ?)`,
      [manuscriptId, state],
    );
    return result.insertId;
  }

  async function zoteroJob(state: string, error: string | null, at: string): Promise<void> {
    await execute(
      harness.pool,
      `INSERT INTO job (kind, payload, state, last_error, updated_at)
       VALUES ('zotero.sync', CAST('{}' AS JSON), ?, ?, ?)`,
      [state, error, at],
    );
  }

  it('says nothing is waiting when nothing is', async () => {
    await makeEssay(harness.pool, 'A finished chapter', 'private', 'Plain text.');
    const attention = await readAttention(harness.pool, viewer());
    expect(nothingNeedsAttention(attention)).toBe(true);

    const page = await getPage(harness, '/admin', admin);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Nothing is waiting on you.');
  });

  it('counts marks left in the text and links to the list of them', async () => {
    await makeEssay(
      harness.pool,
      'Chapter with gaps',
      'private',
      'A claim. [[source-needed:a1]]\n\nAnother. [[source-needed:a2]] [[come-back:b1]]',
    );
    const attention = await readAttention(harness.pool, viewer());
    expect(attention.marks['source-needed']).toBe(2);
    expect(attention.marks['come-back']).toBe(1);

    const page = await getPage(harness, '/admin', admin);
    expect(page.body).toContain('href="/admin/to-finish?kind=source-needed"');
    expect(page.body).toContain('href="/admin/to-finish?kind=come-back"');
    expect(page.body).not.toContain('href="/admin/to-finish?kind=re-edit"');
  });

  it('lists typing not yet saved, until the essay is saved', async () => {
    const essay = await makeEssay(harness.pool, 'Half typed', 'private', 'First words.');
    const saved = await saveDraft(harness.pool, essay.id, {
      title: 'Half typed',
      bodyMarkdown: 'First words, and more.',
      baseRevision: 1,
      seenVersion: 0,
    });
    if (saved.outcome !== 'saved') throw new Error(`draft not saved: ${saved.outcome}`);

    const before = await readAttention(harness.pool, viewer());
    expect(before.drafts.map((draft) => draft.essayId)).toEqual([essay.id]);
    const page = await getPage(harness, '/admin', admin);
    expect(page.body).toContain(`href="/admin/essays/${essay.id}/edit"`);

    await updateEssay(
      harness.pool,
      essay.id,
      {
        title: 'Half typed',
        titleOriginal: '',
        language: '',
        summary: '',
        visibility: 'private',
        noindex: false,
        bodyMarkdown: 'First words, and more.',
        status: 'draft',
      },
      undefined,
      { revision: 1, draftVersion: saved.version },
    );
    const after = await readAttention(harness.pool, viewer());
    expect(after.drafts).toEqual([]);
  });

  it('reports a manuscript whose newest build failed, and not one fixed since', async () => {
    const broken = await makeManuscript(harness.pool, 'Broken thesis', 'private');
    const fixed = await makeManuscript(harness.pool, 'Fixed thesis', 'private');
    const failedId = await build(broken, 'failed');
    await build(fixed, 'failed');
    await build(fixed, 'succeeded');

    const attention = await readAttention(harness.pool, viewer());
    expect(attention.failedBuilds.map((entry) => [entry.manuscriptId, entry.buildId])).toEqual([
      [broken, failedId],
    ]);

    const page = await getPage(harness, '/admin', admin);
    expect(page.body).toContain(`href="/admin/manuscripts/${broken}/outline#compile"`);
    expect(page.body).not.toContain(`href="/admin/manuscripts/${fixed}/outline#compile"`);
  });

  it('counts open reviewer comments and drops resolved ones', async () => {
    const essay = await makeEssay(harness.pool, 'Shared chapter', 'private', 'Text.');
    const issued = await issueShare(harness.pool, {
      essayId: essay.id,
      label: 'Reader',
      expiresInDays: 30,
    });
    const first = await addShareComment(harness.pool, {
      essayId: essay.id,
      shareId: issued.share.id,
      blockIndex: null,
      body: 'Needs a date.',
    });
    await addShareComment(harness.pool, {
      essayId: essay.id,
      shareId: issued.share.id,
      blockIndex: null,
      body: 'Which archive?',
    });

    const attention = await readAttention(harness.pool, viewer());
    expect(attention.comments).toEqual([{ essayId: essay.id, title: 'Shared chapter', open: 2 }]);
    const page = await getPage(harness, '/admin', admin);
    expect(page.body).toContain(`href="/admin/essays/${essay.id}/edit#reviewer-comments"`);

    await execute(
      harness.pool,
      'UPDATE essay_share_comment SET resolved_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
      [first],
    );
    const after = await readAttention(harness.pool, viewer());
    expect(after.comments[0]?.open).toBe(1);
  });

  it('warns about a live link ending within a week, and not a revoked or distant one', async () => {
    const essay = await makeEssay(harness.pool, 'Linked chapter', 'private', 'Text.');
    const soon = await issueShare(harness.pool, {
      essayId: essay.id,
      label: 'Ending soon',
      expiresInDays: 3,
    });
    await issueShare(harness.pool, { essayId: essay.id, label: 'Far off', expiresInDays: 60 });
    const revoked = await issueShare(harness.pool, {
      essayId: essay.id,
      label: 'Revoked',
      expiresInDays: 2,
    });
    await revokeShare(harness.pool, essay.id, revoked.share.id);

    const attention = await readAttention(harness.pool, viewer());
    expect(attention.expiringShares.map((share) => share.label)).toEqual([soon.share.label]);
    const page = await getPage(harness, '/admin', admin);
    expect(page.body).toContain(`href="/admin/essays/${essay.id}/edit#shares"`);
    expect(page.body).toContain('Ending soon');
    expect(page.body).not.toContain('Far off');
  });

  it('lists Word imports waiting to be reviewed or thrown away', async () => {
    await execute(
      harness.pool,
      `INSERT INTO word_import (original_filename, state)
       VALUES ('Ready.docx', 'ready'), ('Broken.docx', 'failed'),
              ('Done.docx', 'imported'), ('Waiting.docx', 'pending')`,
    );
    const attention = await readAttention(harness.pool, viewer());
    expect(attention.imports.map((item) => item.filename).sort()).toEqual([
      'Broken.docx',
      'Ready.docx',
    ]);
  });

  it('reports a failed Zotero sync only until a later one succeeds', async () => {
    await zoteroJob('failed', 'Key <rejected> by Zotero', '2026-01-01 10:00:00');
    const failed = await readAttention(harness.pool, viewer());
    expect(failed.zoteroSync?.error).toBe('Key <rejected> by Zotero');

    const page = await getPage(harness, '/admin', admin);
    // The worker's message is the operator's to read, escaped like any text.
    expect(page.body).toContain('Key &lt;rejected&gt; by Zotero');

    await zoteroJob('succeeded', null, '2026-01-02 10:00:00');
    const fixed = await readAttention(harness.pool, viewer());
    expect(fixed.zoteroSync).toBeNull();
  });

  it('names no private item to a viewer who may not see it', async () => {
    const essay = await makeEssay(
      harness.pool,
      'Private chapter',
      'private',
      'Gap. [[source-needed:c1]]',
    );
    await saveDraft(harness.pool, essay.id, {
      title: 'Private chapter',
      bodyMarkdown: 'Gap, typed over.',
      baseRevision: 1,
      seenVersion: 0,
    });
    const manuscript = await makeManuscript(harness.pool, 'Private thesis', 'private');
    await build(manuscript, 'failed');
    const issued = await issueShare(harness.pool, {
      essayId: essay.id,
      label: 'Soon',
      expiresInDays: 2,
    });
    await addShareComment(harness.pool, {
      essayId: essay.id,
      shareId: issued.share.id,
      blockIndex: null,
      body: 'A note.',
    });

    const attention = await readAttention(harness.pool, ANONYMOUS);
    expect(attention.marks['source-needed']).toBe(0);
    expect(attention.drafts).toEqual([]);
    expect(attention.failedBuilds).toEqual([]);
    expect(attention.comments).toEqual([]);
    expect(attention.expiringShares).toEqual([]);

    const visitor = await getPage(harness, '/admin', new Map());
    expect(visitor.body).not.toContain('Private chapter');
  });
});
