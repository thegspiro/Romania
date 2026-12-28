/**
 * The essay working copy, end to end through HTTP and MySQL.
 *
 * Two things have to hold. Autosaved typing must never reach a reader or alter
 * the saved essay, and no window may overwrite text its operator never saw --
 * whether that text was saved as a version or only autosaved.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import {
  createHarness,
  databaseAvailable,
  getPage,
  postForm,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEntity, makeEssay } from './fixtures.js';
import { queryRows } from '../../src/db/pool.js';
import { countEssayRevisions, findEssayById } from '../../src/content/essays.js';
import { findDraft } from '../../src/content/drafts.js';
import { adminViewer } from '../../src/content/visibility.js';

const available = await databaseAvailable();

describe.skipIf(!available)('essay working copies', () => {
  let harness: Harness;
  let admin: Map<string, string>;
  let csrf: string;
  let id: number;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
    id = (await makeEssay(harness.pool, 'Chapter One', 'public', 'The saved text.')).id;
    csrf = (await getPage(harness, `/admin/essays/${id}/edit`, admin)).csrf;
  });

  const stored = async () => {
    const essay = await findEssayById(harness.pool, id, adminViewer(harness.userId));
    if (essay === null) throw new Error('essay missing');
    return essay;
  };

  async function autosave(
    bodyMarkdown: string,
    seen: { base?: number; version?: number; title?: string } = {},
  ): Promise<{ statusCode: number; json: Record<string, unknown> }> {
    const response = await postForm(harness, `/admin/essays/${id}/draft`, admin, {
      _csrf: csrf,
      title: seen.title ?? 'Chapter One',
      bodyMarkdown,
      baseRevision: String(seen.base ?? 1),
      draftVersion: String(seen.version ?? 0),
    });
    return {
      statusCode: response.statusCode,
      json: JSON.parse(response.body) as Record<string, unknown>,
    };
  }

  /** The number a window would hold after the last autosave. */
  const seenVersion = async (): Promise<number> =>
    (await findDraft(harness.pool, id))?.version ?? 0;

  function save(
    bodyMarkdown: string,
    seen: { base?: number; version?: number; status?: string } | null,
  ): ReturnType<typeof postForm> {
    return postForm(harness, `/admin/essays/${id}`, admin, {
      _csrf: csrf,
      title: 'Chapter One',
      visibility: 'public',
      status: seen?.status ?? 'draft',
      bodyMarkdown,
      ...(seen === null
        ? {}
        : { baseRevision: String(seen.base ?? 1), draftVersion: String(seen.version ?? 0) }),
    });
  }

  it('keeps typing without touching the essay, its history or its mentions', async () => {
    await makeEntity(harness.pool, 'person', 'Ion Iliescu', 'public');
    const result = await autosave('Half a sentence about [[person:ion-iliescu]]');

    expect(result.json).toMatchObject({ saved: true, outdated: false });
    expect((await stored()).bodyMarkdown).toBe('The saved text.');
    expect(await countEssayRevisions(harness.pool, id)).toBe(1);
    expect(
      await queryRows<RowDataPacket>(
        harness.pool,
        'SELECT id FROM mention WHERE from_item_id = ?',
        [id],
      ),
    ).toHaveLength(0);
  });

  it('never shows a working copy to a visitor, on the page or in search results', async () => {
    await autosave('Unfinished zanzibar claim.', { title: 'Zanzibar working title' });

    for (const url of ['/essays/chapter-one', '/essays', '/essays?q=zanzibar']) {
      const page = await harness.app.inject({ method: 'GET', url });
      expect(page.statusCode).toBe(200);
      expect(page.body.replace(/value="zanzibar"/g, '')).not.toMatch(/Unfinished|Zanzibar working/);
    }
  });

  it('refuses a visitor', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: `/admin/essays/${id}/draft`,
      payload: {},
    });
    expect(response.statusCode).not.toBe(200);
    expect(await findDraft(harness.pool, id)).toBeNull();
  });

  it('refuses a request without a CSRF token', async () => {
    const response = await postForm(harness, `/admin/essays/${id}/draft`, admin, {
      bodyMarkdown: 'x',
    });
    expect(response.statusCode).toBe(403);
  });

  it('answers 404 for an essay that does not exist', async () => {
    const response = await postForm(harness, '/admin/essays/999999/draft', admin, {
      _csrf: csrf,
      bodyMarkdown: 'x',
    });
    expect(response.statusCode).toBe(404);
  });

  it('opens the editor on the working copy and says that it is one', async () => {
    await autosave('Typed but not saved.', { title: 'A working title' });
    const page = await getPage(harness, `/admin/essays/${id}/edit`, admin);

    expect(page.body).toContain('Typed but not saved.');
    expect(page.body).toContain('value="A working title"');
    expect(page.body).toContain('This is your working copy');
    expect(page.body).toContain(`name="draftVersion" value="${await seenVersion()}"`);
  });

  it('turns the working copy into the essay when a version is saved', async () => {
    await autosave('Finished sentence.');
    const result = await save('Finished sentence.', { version: await seenVersion() });

    expect(result.location).toBe(`/admin/essays/${id}/edit?msg=essay_updated`);
    expect((await stored()).bodyMarkdown).toBe('Finished sentence.');
    expect(await findDraft(harness.pool, id)).toBeNull();
    expect(await countEssayRevisions(harness.pool, id)).toBe(2);
  });

  it('does not bring a copy back when an autosave lands just after its save', async () => {
    await save('Finished sentence.', {});
    expect((await autosave('Finished sentence.')).json).toMatchObject({ saved: true, version: 0 });
    expect(await findDraft(harness.pool, id)).toBeNull();
  });

  it('stops a second window from overwriting the first one’s typing', async () => {
    await autosave('Window A.');
    const second = await autosave('Window B.');

    expect(second.statusCode).toBe(409);
    expect((await findDraft(harness.pool, id))?.bodyMarkdown).toBe('Window A.');
  });

  it('keeps typing based on an older version, and says the essay moved on', async () => {
    await save('Saved in window A.', {});
    expect((await autosave('Typed in window B.')).json).toMatchObject({
      saved: true,
      outdated: true,
    });
    const page = await getPage(harness, `/admin/essays/${id}/edit`, admin);
    expect(page.body).toContain('Typed in window B.');
    expect(page.body).toContain('saved somewhere else');
  });

  it('shows both texts instead of overwriting a version saved elsewhere', async () => {
    await save('Saved in window A.', {});
    const conflict = await save('Saved in window B.', {});

    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain('Saved in window A.');
    expect(conflict.body).toContain('Saved in window B.');
    expect((await stored()).bodyMarkdown).toBe('Saved in window A.');

    // The page has now shown the other version, so saving from it is accepted.
    expect(conflict.body).toContain('name="baseRevision" value="2"');
    const settled = await save('Both, merged.', { base: 2 });
    expect(settled.statusCode).toBe(302);
    expect((await stored()).bodyMarkdown).toBe('Both, merged.');
  });

  it('shows both texts instead of discarding another window’s unsaved typing', async () => {
    await autosave('Typed in window A.');
    const conflict = await save('Saved in window B.', {});

    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain('Typed in window A.');
    expect((await stored()).bodyMarkdown).toBe('The saved text.');
    expect((await findDraft(harness.pool, id))?.bodyMarkdown).toBe('Typed in window A.');
  });

  it('asks about both when the essay was saved and also being typed in', async () => {
    await save('Saved in window A.', {});
    await autosave('Typed in window A.', { base: 2 });

    const first = await save('Window B.', {});
    expect(first.body).toContain('Saved in window A.');
    const second = await save('Window B.', { base: 2 });
    expect(second.statusCode).toBe(409);
    expect(second.body).toContain('Typed in window A.');
  });

  it('escapes the texts it compares', async () => {
    await save('<script>alert(1)</script>', {});
    const conflict = await save('<img src=x onerror=alert(2)>', {});
    expect(conflict.body).not.toContain('<script>alert(1)');
    expect(conflict.body).not.toContain('<img src=x');
  });

  it('still saves a form that carries no version, as before', async () => {
    await save('First.', null);
    expect((await save('Second.', null)).statusCode).toBe(302);
    expect((await stored()).bodyMarkdown).toBe('Second.');
  });

  it('does not make a version out of a change of line endings', async () => {
    await save('Line one.\n\nLine two.', {});
    await save('Line one.\r\n\r\nLine two.', { base: 2 });
    expect(await countEssayRevisions(harness.pool, id)).toBe(2);
  });

  it('discards a working copy on request, but not one that has moved on', async () => {
    await autosave('One.');
    const first = await seenVersion();
    await autosave('Two.', { version: first });

    const stale = await postForm(harness, `/admin/essays/${id}/draft/discard`, admin, {
      _csrf: csrf,
      draftVersion: String(first),
    });
    expect(stale.location).toContain('msg=draft_changed');
    expect((await findDraft(harness.pool, id))?.bodyMarkdown).toBe('Two.');

    await postForm(harness, `/admin/essays/${id}/draft/discard`, admin, {
      _csrf: csrf,
      draftVersion: String(await seenVersion()),
    });
    expect(await findDraft(harness.pool, id)).toBeNull();
  });

  it('does not take a new working copy for one that was discarded', async () => {
    await autosave('One.');
    const discarded = await seenVersion();
    await postForm(harness, `/admin/essays/${id}/draft/discard`, admin, {
      _csrf: csrf,
      draftVersion: String(discarded),
    });
    await autosave('Typed afterwards.');

    // The other window still shows the first copy, and tries all three.
    expect((await autosave('Old window.', { version: discarded })).statusCode).toBe(409);
    expect((await save('Old window.', { version: discarded })).statusCode).toBe(409);
    await postForm(harness, `/admin/essays/${id}/draft/discard`, admin, {
      _csrf: csrf,
      draftVersion: String(discarded),
    });
    expect((await findDraft(harness.pool, id))?.bodyMarkdown).toBe('Typed afterwards.');
  });

  it('asks about a title that is only in another window’s working copy', async () => {
    await autosave('The saved text.', { title: 'A Better Title' });
    const conflict = await save('The saved text.', {});
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain('A Better Title');
    expect((await findDraft(harness.pool, id))?.title).toBe('A Better Title');
  });

  it('asks before an older window takes a status back', async () => {
    await save('The saved text.', { status: 'final' });
    const conflict = await save('The saved text.', {});
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain('marked “final”');
    expect((await stored()).status).toBe('final');
  });

  it('keeps unsaved typing when an old revision is restored', async () => {
    await save('Second version.', {});
    await autosave('Typed afterwards.', { base: 2 });
    await postForm(harness, `/admin/essays/${id}/revisions/1/restore`, admin, { _csrf: csrf });

    expect((await stored()).bodyMarkdown).toBe('The saved text.');
    expect((await findDraft(harness.pool, id))?.bodyMarkdown).toBe('Typed afterwards.');
  });

  it('keeps the typing when a save is refused for a missing title', async () => {
    const page = await postForm(harness, `/admin/essays/${id}`, admin, {
      _csrf: csrf,
      title: '',
      bodyMarkdown: 'Long paragraph.',
      baseRevision: '1',
      draftVersion: '0',
    });
    expect(page.statusCode).toBe(400);
    expect(page.body).toContain('Long paragraph.');
    expect(page.body).toContain('name="baseRevision" value="1"');
  });
});
