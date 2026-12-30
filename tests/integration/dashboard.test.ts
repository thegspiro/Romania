/**
 * The first page of the administration area, and the names the timeline offers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  databaseAvailable,
  getPage,
  postForm,
  signIn,
  sourceForm,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEntity, makeEssay, makeManuscript, makeSource, sourceInput } from './fixtures.js';
import {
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
} from '../../src/content/dashboard.js';
import { saveDraft } from '../../src/content/drafts.js';
import { issueShare, revokeShare } from '../../src/content/sharing.js';
import { setEssayVisibility } from '../../src/content/essays.js';
import { addSection } from '../../src/content/manuscripts.js';
import { createRelationship, listPredicates } from '../../src/content/relationships.js';
import { createSource } from '../../src/content/sources.js';
import { listTimelineChoices } from '../../src/content/timeline.js';
import { ANONYMOUS, adminViewer, type Visibility } from '../../src/content/visibility.js';
import { execute } from '../../src/db/pool.js';

const available = await databaseAvailable();

describe.skipIf(!available)('dashboard and timeline choices', () => {
  let harness: Harness;
  let admin: Map<string, string>;
  const viewer = adminViewer(1);
  const visitor = new Map<string, string>();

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

  const savedAt = (id: number, when: string) =>
    execute(harness.pool, 'UPDATE essay_revision SET created_at = ? WHERE content_item_id = ?', [
      when,
      id,
    ]);

  describe('dashboard', () => {
    it('starts with the first steps, and drops them once each is done', async () => {
      const empty = await getPage(harness, '/admin', admin);
      expect(empty.statusCode).toBe(200);
      expect(empty.body).toContain('First steps');
      expect(empty.body).toContain('href="/admin/imports"');
      expect(empty.body).not.toContain('Carry on writing');
      expect(empty.body).not.toContain('Waiting for you');

      const essay = await makeEssay(harness.pool, 'Chapter one', 'private', 'Some words here.');
      await makeSource(harness.pool, 'A book', 'private');
      const some = await getPage(harness, '/admin', admin);
      expect(some.body.match(/class="is-done"/g)).toHaveLength(2);

      const manuscript = await makeManuscript(harness.pool, 'The dissertation', 'private');
      await addSection(harness.pool, manuscript, essay.id, { depth: 0 });
      const done = await getPage(harness, '/admin', admin);
      expect(done.body).not.toContain('First steps');
      expect(done.body).toContain('3 words in 1 piece, 0 final.');
    });

    it('puts the piece last written in first, whatever was published since', async () => {
      const older = await makeEssay(harness.pool, 'Older', 'private', 'One.');
      const newer = await makeEssay(harness.pool, 'Newer', 'private', 'Two.');
      const oldest = await makeEssay(harness.pool, 'Oldest', 'private', 'Three.');
      await savedAt(older.id, '2020-01-02 00:00:00');
      await savedAt(newer.id, '2020-01-03 00:00:00');
      await savedAt(oldest.id, '2020-01-01 00:00:00');
      await setEssayVisibility(harness.pool, older.id, 'public');

      const titles = async () =>
        (await listRecentPieces(harness.pool, viewer)).map((piece) => piece.title);
      expect(await titles()).toEqual(['Newer', 'Older', 'Oldest']);

      // Typing counts, saved as a version or not.
      await saveDraft(harness.pool, oldest.id, {
        title: 'Oldest',
        bodyMarkdown: 'Three, and more.',
        baseRevision: 1,
        seenVersion: 0,
      });
      expect(await titles()).toEqual(['Oldest', 'Newer', 'Older']);
      const page = await getPage(harness, '/admin', admin);
      expect(page.body).toContain('Has changes not saved as a version.');
      expect(page.body).toContain(`href="/admin/essays/${oldest.id}/edit" aria-label="Continue`);
    });

    it('lists what is waiting, with a way to each', async () => {
      const essay = await makeEssay(
        harness.pool,
        'Marked',
        'private',
        'A claim. [[source-needed:abc123]] More. [[come-back:def456]]',
      );
      await execute(
        harness.pool,
        `INSERT INTO essay_share_comment (content_item_id, body, resolved_at)
         VALUES (?, 'Open', NULL), (?, 'Done', NOW(3))`,
        [essay.id, essay.id],
      );
      await execute(
        harness.pool,
        `INSERT INTO word_import (original_filename, state)
         VALUES ('a.docx', 'ready'), ('b.docx', 'failed'), ('c.docx', 'imported')`,
      );

      const page = await getPage(harness, '/admin', admin);
      expect(page.body).toContain('1 passage needs a source');
      expect(page.body).toContain('href="/admin/to-finish?kind=source-needed"');
      expect(page.body).toContain('1 passage to come back to');
      expect(page.body).toContain('1 comment to answer on “Marked”');
      expect(page.body).toContain('1 Word document to review');
      expect(page.body).toContain('1 Word document could not be read');
      expect(page.body).not.toContain('to edit again');

      const editor = await getPage(harness, `/admin/essays/${essay.id}/edit`, admin);
      expect(editor.body).toContain('id="comments"');
    });

    it('warns of what failed or is about to end, until it is put right', async () => {
      const broken = await makeManuscript(harness.pool, 'Broken thesis', 'private');
      const mended = await makeManuscript(harness.pool, 'Mended thesis', 'private');
      const build = (manuscript: number, state: string) =>
        execute(
          harness.pool,
          `INSERT INTO manuscript_build (manuscript_item_id, format, audience, state)
           VALUES (?, 'pdf', 'admin', ?)`,
          [manuscript, state],
        );
      await build(broken, 'failed');
      await build(mended, 'failed');
      await build(mended, 'succeeded');

      const { id } = await makeEssay(harness.pool, 'Shared chapter', 'private', 'Text.');
      const share = (label: string, expiresInDays: number) =>
        issueShare(harness.pool, { essayId: id, label, expiresInDays });
      await share('Prof. Soon', 3);
      await share('Prof. Later', 60);
      const revoked = await share('Prof. Revoked', 2);
      await revokeShare(harness.pool, id, revoked.share.id);

      const sync = (state: string, error: string | null, at: string) =>
        execute(
          harness.pool,
          `INSERT INTO job (kind, payload, state, last_error, updated_at)
           VALUES ('zotero.sync', CAST('{}' AS JSON), ?, ?, ?)`,
          [state, error, at],
        );
      await sync('failed', 'Key <rejected>', '2026-01-01 10:00:00');

      const { body } = await getPage(harness, '/admin', admin);
      expect(body).toContain(`href="/admin/manuscripts/${broken}/outline#compile"`);
      expect(body).not.toContain(`href="/admin/manuscripts/${mended}/outline#compile"`);
      expect(body).toContain(`href="/admin/essays/${id}/edit#shares"`);
      expect(body).toMatch(/for Prof\. Soon ends in [23] days/);
      expect(body).not.toMatch(/Prof\. (Later|Revoked)/);
      expect(body).toContain('The last Zotero sync failed');
      expect(body).toContain('Key &lt;rejected&gt;');

      await sync('succeeded', null, '2026-01-02 10:00:00');
      expect((await getPage(harness, '/admin', admin)).body).not.toContain('sync failed');

      for (const read of [listFailedBuilds, listEndingShares, listUnsavedDrafts]) {
        expect(await read(harness.pool, ANONYMOUS)).toEqual([]);
      }
      expect(await findFailedSync(harness.pool, ANONYMOUS)).toBeNull();
    });

    it('names a piece with unsaved typing that the recent ones have pushed out', async () => {
      const old = await makeEssay(harness.pool, 'Half typed', 'private', 'First.');
      await saveDraft(harness.pool, old.id, {
        title: 'Half typed',
        bodyMarkdown: 'First, and more.',
        baseRevision: 1,
        seenVersion: 0,
      });
      const text = '“Half typed” has changes not saved as a version';
      expect((await getPage(harness, '/admin', admin)).body).not.toContain(text);

      await execute(harness.pool, "UPDATE essay_draft SET updated_at = '2020-01-01'");
      await execute(harness.pool, "UPDATE essay_revision SET created_at = '2020-01-01'");
      for (const title of ['One', 'Two', 'Three', 'Four', 'Five']) {
        await makeEssay(harness.pool, title, 'private', 'Text.');
      }
      expect((await getPage(harness, '/admin', admin)).body).toContain(text);
    });

    it('tells a visitor nothing, even about what is published', async () => {
      const essay = await makeEssay(harness.pool, 'Public', 'public', 'Words.');
      const manuscript = await makeManuscript(harness.pool, 'Public too', 'public');
      await addSection(harness.pool, manuscript, essay.id, { depth: 0 });
      await execute(
        harness.pool,
        `INSERT INTO essay_share_comment (content_item_id, body) VALUES (?, 'Open')`,
        [essay.id],
      );
      await execute(
        harness.pool,
        `INSERT INTO word_import (original_filename, state) VALUES ('a.docx', 'ready')`,
      );

      expect(await listRecentPieces(harness.pool, ANONYMOUS)).toEqual([]);
      expect(await listCommentedPieces(harness.pool, ANONYMOUS)).toEqual([]);
      expect(await listManuscriptProgress(harness.pool, ANONYMOUS)).toEqual([]);
      expect((await countHoldings(harness.pool, ANONYMOUS)).essay).toBe(0);
      expect(await countWaitingImports(harness.pool, ANONYMOUS)).toEqual({ ready: 0, failed: 0 });
      expect(await countWaitingTexts(harness.pool, ANONYMOUS)).toEqual({ ready: 0, failed: 0 });
      expect((await getPage(harness, '/admin', visitor)).statusCode).toBe(302);
    });
  });

  describe('source form', () => {
    it('sends the fields of each type, and says what a footnote still needs', async () => {
      const form = await getPage(harness, '/admin/sources/new', admin);
      expect(form.body).toContain('data-fields="containerTitle volume issue page doi"');
      expect(form.body).toContain('{&quot;containerTitle&quot;:&quot;Journal&quot;}');

      const id = await createSource(
        harness.pool,
        sourceInput({ title: 'Bare', publisher: '', publisherPlace: '' }),
      );
      const edit = await getPage(harness, `/admin/sources/${id}/edit`, admin);
      expect(edit.body).toMatch(
        /A full footnote also needs: [^<]*publisher, place of publication\./,
      );
    });

    it('opens the government record when it holds something', async () => {
      const details = /<details class="form-group" id="government-record"( open)?>/;
      const blank = await getPage(harness, '/admin/sources/new', admin);
      expect(details.exec(blank.body)?.[1]).toBeUndefined();

      const id = await makeSource(harness.pool, 'A cable', 'private');
      const before = await getPage(harness, `/admin/sources/${id}/edit`, admin);
      const saved = await postForm(harness, `/admin/sources/${id}`, admin, {
        ...sourceForm({ title: 'A cable', cableNumber: '89BUCHAREST1' }),
        _csrf: before.csrf,
      });
      expect(saved.statusCode).toBe(302);
      const after = await getPage(harness, `/admin/sources/${id}/edit`, admin);
      expect(details.exec(after.body)?.[1]).toBe(' open');
    });
  });

  describe('names the timeline offers', () => {
    const connect = async (
      from: number,
      code: string,
      to: number,
      visibility: Visibility,
    ): Promise<void> => {
      const predicate = (await listPredicates(harness.pool)).find((entry) => entry.code === code);
      const made = await createRelationship(harness.pool, {
        fromItemId: from,
        toItemId: to,
        predicateId: predicate!.id,
        note: null,
        visibility,
      });
      expect(made.ok).toBe(true);
    };
    const event = (title: string, visibility: Visibility, detail: Record<string, string> = {}) =>
      makeEntity(harness.pool, 'event', title, visibility, {
        startDate: '1989-12-21',
        startPrecision: 'day',
        ...detail,
      });

    it('offers a visitor only what leads to a published event in the open', async () => {
      await makeEntity(harness.pool, 'place', 'Open square', 'public');
      await makeEntity(harness.pool, 'place', 'Closed office', 'private');
      await makeEntity(harness.pool, 'place', 'Secret meeting town', 'public');
      await makeEntity(harness.pool, 'place', 'Town with no events', 'public');
      const rally = await event('Rally', 'public', { placeSlug: 'open-square' });
      await event('Briefing', 'public', { placeSlug: 'closed-office' });
      const meeting = await event('Meeting', 'private', { placeSlug: 'secret-meeting-town' });

      const speaker = await makeEntity(harness.pool, 'person', 'Speaker', 'public');
      const informant = await makeEntity(harness.pool, 'person', 'Informant', 'private');
      const watched = await makeEntity(harness.pool, 'person', 'Watched', 'public');
      const guest = await makeEntity(harness.pool, 'person', 'Guest', 'public');
      await connect(speaker, 'participated_in', rally, 'public');
      await connect(informant, 'participated_in', rally, 'public');
      await connect(watched, 'participated_in', rally, 'private');
      await connect(guest, 'participated_in', meeting, 'public');

      const seen = await listTimelineChoices(harness.pool, ANONYMOUS);
      expect(seen.places.map((choice) => choice.title)).toEqual(['Open square']);
      expect(seen.subjects.map((choice) => choice.title)).toEqual(['Open square', 'Speaker']);

      const all = await listTimelineChoices(harness.pool, viewer);
      expect(all.places).toHaveLength(3);
      expect(all.subjects.map((choice) => choice.title)).toEqual([
        'Closed office',
        'Guest',
        'Informant',
        'Open square',
        'Secret meeting town',
        'Speaker',
        'Watched',
      ]);

      const page = await getPage(harness, '/timeline', visitor);
      expect(page.body).toContain('<option value="person:speaker">Speaker</option>');
      for (const name of ['Informant', 'Watched', 'Guest', 'Closed office', 'Secret meeting']) {
        expect(page.body).not.toContain(name);
      }

      // Each name offered finds something: a choice is never a dead end.
      for (const choice of seen.subjects) {
        const found = await getPage(
          harness,
          `/timeline?related=${choice.kind}:${choice.slug}`,
          visitor,
        );
        expect(found.body).toContain('Rally');
        expect(found.body).toContain(`value="${choice.kind}:${choice.slug}" selected`);
      }

      // Asked for outright, a private name answers as one that does not exist.
      const answer = async (slug: string) =>
        (await getPage(harness, `/timeline?related=person:${slug}`, visitor)).body
          .replaceAll(slug, 'X')
          .replace(/nonce="[^"]*"/g, '');
      expect(await answer('informant')).toBe(await answer('nobody-here'));
    });

    it('offers somebody an event names in its own text', async () => {
      await makeEntity(harness.pool, 'person', 'Named', 'public');
      await event('Rally', 'public', { bodyMarkdown: 'With [[person:named]].' });
      const { subjects } = await listTimelineChoices(harness.pool, ANONYMOUS);
      expect(subjects.map((choice) => choice.title)).toEqual(['Named']);
    });

    it('tells an empty timeline from filters that found nothing', async () => {
      const mine = await getPage(harness, '/timeline', admin);
      expect(mine.body).toContain('No events yet.');
      expect(mine.body).toContain('href="/admin/events/new"');
      expect(mine.body).not.toContain('class="filter-form"');

      // A visitor is told the same whether or not anything is unpublished.
      const before = await getPage(harness, '/timeline', visitor);
      expect(before.body).toContain('Nothing published yet.');
      await event('Hidden', 'private');
      const after = await getPage(harness, '/timeline', visitor);
      expect(after.body.replace(/nonce="[^"]*"/g, '')).toBe(
        before.body.replace(/nonce="[^"]*"/g, ''),
      );

      const filtered = await getPage(harness, '/timeline?from=1700&to=1701', admin);
      expect(filtered.body).toContain('No events match.');
      expect(filtered.body).toContain('class="filter-form"');
    });
  });
});
