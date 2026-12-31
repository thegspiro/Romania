/**
 * What `attention.ts` adds to the dashboard's "Waiting for you" list: each
 * entry appears when there is something to do, goes away when it has been
 * done, and links to where it is done.
 */
import { describe, expect, it, beforeAll, beforeEach, afterAll } from 'vitest';
import { execute } from '../../src/db/pool.js';
import { readAttention } from '../../src/content/attention.js';
import { issueShare, revokeShare } from '../../src/content/sharing.js';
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
    const essay = await makeEssay(harness.pool, 'Private chapter', 'private', 'Text.');
    const manuscript = await makeManuscript(harness.pool, 'Private thesis', 'private');
    await build(manuscript, 'failed');
    await issueShare(harness.pool, { essayId: essay.id, label: 'Soon', expiresInDays: 2 });

    const attention = await readAttention(harness.pool, ANONYMOUS);
    expect(attention.failedBuilds).toEqual([]);
    expect(attention.expiringShares).toEqual([]);

    const visitor = await getPage(harness, '/admin', new Map());
    expect(visitor.body).not.toContain('Private chapter');
    expect(visitor.body).not.toContain('Private thesis');
  });
});
