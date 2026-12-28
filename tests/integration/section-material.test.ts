/**
 * The panel beside the text, and the private links it reads.
 *
 * What matters: every suggestion says why, the lists follow the unsaved text,
 * and nothing about a link ever reaches a reader or a public export.
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  databaseAvailable,
  getPage,
  postForm,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEntity, makeEssay, makeSource } from './fixtures.js';
import { exportCorpus } from '../../src/content/export.js';
import { loadSectionMaterial, type SectionMaterial } from '../../src/content/section-material.js';
import { listLinksOfSource, setSourceLink } from '../../src/content/source-links.js';
import { ANONYMOUS, adminViewer } from '../../src/content/visibility.js';

const available = await databaseAvailable();

describe.skipIf(!available)('sources beside the text', () => {
  let harness: Harness;
  let admin: Map<string, string>;
  let person: number;
  let place: number;
  let essay: number;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
    person = await makeEntity(harness.pool, 'person', 'Maria Doe', 'private');
    place = await makeEntity(harness.pool, 'place', 'Oldtown', 'private');
    essay = (await makeEssay(harness.pool, 'Chapter One', 'private', 'Empty.')).id;
  });

  const load = (markdown: string, paragraph?: string): Promise<SectionMaterial> =>
    loadSectionMaterial(harness.pool, adminViewer(harness.userId), {
      essayId: essay,
      markdown,
      ...(paragraph === undefined ? {} : { paragraph }),
    });

  it('lists what the text cites, with the pages used and where else it is cited', async () => {
    await makeSource(harness.pool, 'First Book', 'private');
    await makeSource(harness.pool, 'Second Book', 'private');
    await makeEssay(harness.pool, 'Chapter Two', 'private', 'x[[cite:first-book|3]]');

    const text =
      'a[[cite:first-book|12]] b[[cite:second-book]] c[[cite:first-book|12]] d[[cite:first-book|40]]';
    const material = await load(text);

    expect(material.cited.map((source) => source.title)).toEqual(['First Book', 'Second Book']);
    expect(material.cited[0]).toMatchObject({ pages: ['12', '40'], otherPieces: 1 });
    expect(material.cited[1]).toMatchObject({ pages: [], otherPieces: 0 });

    // What the current paragraph uses comes first.
    const moved = await load(text, 'b[[cite:second-book]]');
    expect(moved.cited.map((source) => source.title)).toEqual(['Second Book', 'First Book']);
  });

  it('suggests uncited sources, strongest first, and says why', async () => {
    const kept = await makeSource(harness.pool, 'Kept Book', 'private');
    const linked = await makeSource(harness.pool, 'Linked Book', 'private');
    await makeSource(harness.pool, 'Shared Book', 'private');
    await makeSource(harness.pool, 'Entry Book', 'private');
    await makeSource(harness.pool, 'Unrelated Book', 'private');
    await setSourceLink(harness.pool, kept, essay, 'linked');
    await setSourceLink(harness.pool, linked, person, 'linked');
    await setSourceLink(harness.pool, linked, place, 'linked');
    await makeEssay(
      harness.pool,
      'Chapter Two',
      'private',
      '[[person:maria-doe]] again.[[cite:shared-book]]',
    );
    await makeEntity(harness.pool, 'person', 'John Roe', 'private', {
      biography: 'Born early.[[cite:entry-book]]',
    });

    const material = await load('[[person:maria-doe]], [[person:john-roe]] in [[place:oldtown]].');
    expect(material.related.map((source) => [source.title, source.reasons])).toEqual([
      ['Kept Book', ['Kept with this chapter']],
      ['Linked Book', ['Linked to Maria Doe and Oldtown']],
      ['Entry Book', ['Cited in the entry for John Roe']],
      ['Shared Book', ['Cited in Chapter Two, with Maria Doe']],
    ]);

    // Citing it moves it out of the suggestions.
    const cited = await load('[[person:maria-doe]] [[cite:linked-book]]');
    expect(cited.related.map((source) => source.title)).not.toContain('Linked Book');
  });

  it('hides a source from one chapter only, and brings it back', async () => {
    const source = await makeSource(harness.pool, 'Linked Book', 'private');
    await setSourceLink(harness.pool, source, person, 'linked');
    const { csrf } = await getPage(harness, `/admin/essays/${essay}/edit`, admin);

    const send = (path: string, relation?: string): ReturnType<typeof postForm> =>
      postForm(harness, path, admin, {
        _csrf: csrf,
        sourceId: String(source),
        targetId: String(essay),
        returnTo: `/admin/essays/${essay}/edit`,
        ...(relation === undefined ? {} : { relation }),
      });

    const response = await send('/admin/source-links', 'hidden');
    expect(response.location).toBe(`/admin/essays/${essay}/edit?msg=source_linked`);
    const hidden = await load('[[person:maria-doe]]');
    expect(hidden.related).toEqual([]);
    expect(hidden.hidden.map((entry) => entry.title)).toEqual(['Linked Book']);

    const other = (await makeEssay(harness.pool, 'Chapter Two', 'private', 'x')).id;
    const elsewhere = await loadSectionMaterial(harness.pool, adminViewer(harness.userId), {
      essayId: other,
      markdown: '[[person:maria-doe]]',
    });
    expect(elsewhere.related).toHaveLength(1);

    await send('/admin/source-links/remove');
    expect((await load('[[person:maria-doe]]')).related).toHaveLength(1);
  });

  it('counts people and places, and offers names that are not linked', async () => {
    await makeEssay(harness.pool, 'Chapter Two', 'private', '[[person:maria-doe]]');
    const material = await load('[[person:maria-doe]] and [[person:maria-doe|her]] in Oldtown.');
    expect(material.entities).toMatchObject([{ title: 'Maria Doe', count: 2, otherPieces: 1 }]);
    expect(material.unlinked).toMatchObject([{ text: 'Oldtown', kind: 'place', slug: 'oldtown' }]);
  });

  it('refuses a link between the wrong kinds of thing', async () => {
    const source = await makeSource(harness.pool, 'Book', 'private');
    expect(await setSourceLink(harness.pool, person, essay, 'linked')).toBe(false);
    expect(await setSourceLink(harness.pool, source, source, 'linked')).toBe(false);
    expect(await setSourceLink(harness.pool, source, person, 'hidden')).toBe(false);
    expect(await setSourceLink(harness.pool, source, 999_999, 'linked')).toBe(false);
  });

  it('links from a source page and shows it on both ends', async () => {
    const source = await makeSource(harness.pool, 'Book About Her', 'private');
    const page = await getPage(harness, `/admin/sources/${source}/edit`, admin);
    const response = await postForm(harness, '/admin/source-links', admin, {
      _csrf: page.csrf,
      sourceId: String(source),
      targetKind: 'person',
      targetSlug: 'maria-doe',
      returnTo: `/admin/sources/${source}/edit`,
    });
    expect(response.location).toContain('msg=source_linked');

    const viewer = adminViewer(harness.userId);
    expect((await listLinksOfSource(harness.pool, source, viewer)).map((i) => i.title)).toEqual([
      'Maria Doe',
    ]);
    expect((await getPage(harness, `/admin/sources/${source}/edit`, admin)).body).toContain(
      'Unlink Maria Doe',
    );
    expect((await getPage(harness, `/admin/people/${person}/edit`, admin)).body).toContain(
      'Unlink Book About Her',
    );

    const missing = await postForm(harness, '/admin/source-links', admin, {
      _csrf: page.csrf,
      sourceId: String(source),
      targetKind: 'person',
      targetSlug: 'nobody',
      returnTo: 'https://example.com/',
    });
    expect(missing.location).toBe('/admin?msg=source_link_invalid');
  });

  it('shortens each list and escapes what it prints', async () => {
    const names = ['A <b>Book</b>', 'B Book', 'C Book', 'D Book', 'E Book'];
    for (const name of names) {
      await setSourceLink(
        harness.pool,
        await makeSource(harness.pool, name, 'private'),
        essay,
        'linked',
      );
    }
    const page = await getPage(harness, `/admin/essays/${essay}/edit`, admin);
    const response = await postForm(harness, `/admin/essays/${essay}/material`, admin, {
      _csrf: page.csrf,
      bodyMarkdown: 'Nothing here.',
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('A &lt;b&gt;Book&lt;/b&gt;');
    expect(response.body).not.toContain('<b>Book');
    expect(response.body).toContain('Show all 5');
    const more = response.body.indexOf('Show all 5');
    expect(response.body.indexOf('C Book')).toBeLessThan(more);
    expect(response.body.indexOf('D Book')).toBeGreaterThan(more);
    // The page itself carries the same panel, for a browser without scripts.
    expect(page.body).toContain('Show all 5');
  });

  it('tells the writing page what links are called and which sources are missing', async () => {
    await makeSource(harness.pool, 'First Book', 'private');
    const page = await getPage(harness, `/admin/essays/${essay}/edit`, admin);
    const response = await postForm(harness, '/admin/essays/preview', admin, {
      _csrf: page.csrf,
      bodyMarkdown:
        '[[person:maria-doe]][[cite:first-book|3]][[cite:no-such-book]][[cite:no-such-book|2]]',
    });
    expect(JSON.parse(response.body)).toMatchObject({
      titles: { 'person:maria-doe': 'Maria Doe', 'source:first-book': 'First Book' },
      missing: ['no-such-book'],
    });
  });

  it('is closed to visitors and never shows on a public page or in a public export', async () => {
    const source = await makeSource(harness.pool, 'Public Book', 'public');
    const open = await makeEntity(harness.pool, 'person', 'Open Person', 'public');
    await setSourceLink(harness.pool, source, open, 'linked');

    const refused = await harness.app.inject({
      method: 'POST',
      url: `/admin/essays/${essay}/material`,
      payload: {},
    });
    expect(refused.statusCode).not.toBe(200);

    const personPage = await harness.app.inject({ method: 'GET', url: '/people/open-person' });
    expect(personPage.statusCode).toBe(200);
    expect(personPage.body).not.toContain('Public Book');
    const sourcePage = await harness.app.inject({ method: 'GET', url: '/sources/public-book' });
    expect(sourcePage.body).not.toContain('Open Person');

    const directory = await mkdtemp(join(tmpdir(), 'links-export-'));
    try {
      await exportCorpus(harness.pool, ANONYMOUS, join(directory, 'public'));
      expect(await readdir(join(directory, 'public', 'sources'))).not.toContain('links.json');
      await exportCorpus(harness.pool, adminViewer(harness.userId), join(directory, 'full'));
      const links = await readFile(join(directory, 'full', 'sources', 'links.json'), 'utf8');
      expect(JSON.parse(links)).toEqual([
        { source: 'public-book', kind: 'person', target: 'open-person', relation: 'linked' },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
