/**
 * The text of sources: who can read it, finding a passage, and bringing it in.
 *
 * It is mostly other authors' published work, so the property that matters is
 * that nobody but the operator reads a word of it, above all where the source
 * itself is public. Every text here is invented.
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
import { makeEntity, makeEssay, makeManuscript, makeSource } from './fixtures.js';
import { execute } from '../../src/db/pool.js';
import { exportCorpus } from '../../src/content/export.js';
import { addSection, assembleDocument, findManuscriptById } from '../../src/content/manuscripts.js';
import { searchCorpus } from '../../src/content/search.js';
import { loadSectionMaterial } from '../../src/content/section-material.js';
import { issueShare } from '../../src/content/sharing.js';
import { deleteSource, findSourceById } from '../../src/content/sources.js';
import {
  addPage,
  countPages,
  createFromTextImport,
  deletePage,
  savePage,
  findPage,
  findPosition,
  findTextImport,
  listTextImports,
  readPages,
  searchTexts,
  suggestSource,
} from '../../src/content/source-text.js';
import { ANONYMOUS, adminViewer } from '../../src/content/visibility.js';

const STORAGE_ROOT = '/tmp/dissertation-source-text-test-files';
const available = await databaseAvailable();
const SECRET = 'The zeppelin landed near Iași.';

describe.skipIf(!available)('the text of sources', () => {
  let harness: Harness;
  let admin: Map<string, string>;
  let viewer: ReturnType<typeof adminViewer>;

  beforeAll(async () => {
    harness = await createHarness({ STORAGE_ROOT });
    viewer = adminViewer(harness.userId);
  });

  afterAll(async () => {
    await harness?.close();
    await rm(STORAGE_ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
  });

  const add = (source: number, label: string, body: string, after?: number) =>
    addPage(harness.pool, source, { label, body }, after);
  const labels = async (source: number): Promise<string[]> =>
    (await readPages(harness.pool, viewer, source)).map((page) => page.label);

  /** An import as the worker leaves it. */
  async function ready(source: Record<string, string>, pages: [string | null, string][]) {
    const { insertId } = await execute(
      harness.pool,
      `INSERT INTO source_text_import (original_filename, state, proposal, page_count)
       VALUES ('a.html', 'ready', CAST(? AS JSON), ?)`,
      [
        JSON.stringify({
          source,
          description: 'As printed.',
          pages: pages.map(([label, body]) => ({ label, body })),
        }),
        pages.length,
      ],
    );
    return insertId;
  }

  describe('is read by nobody else', () => {
    it('on any page, in search, by a reviewer or in a public document', async () => {
      const source = await makeSource(harness.pool, 'Public Book', 'public');
      await add(source, '45', SECRET);
      const { id } = await makeEssay(
        harness.pool,
        'Chapter',
        'public',
        'A line.[[cite:public-book|45]]',
      );
      const manuscript = await makeManuscript(harness.pool, 'Dissertation', 'public');
      await addSection(harness.pool, manuscript, id, { depth: 0, role: 'body' });
      const share = await issueShare(harness.pool, { essayId: id, label: '', expiresInDays: 7 });

      for (const url of [
        '/sources/public-book',
        '/sources?q=zeppelin',
        '/essays/chapter',
        `/review/${share.token}`,
        `/admin/sources/${source}/text`,
        '/admin/source-texts?q=zeppelin',
        '/admin/text-search?q=zeppelin',
        `/admin/text-page?source=${source}&page=1`,
      ]) {
        expect((await getPage(harness, url, new Map())).body, url).not.toContain('landed');
      }
      expect((await searchCorpus(harness.pool, ANONYMOUS, 'zeppelin')).total).toBe(0);
      const document = await assembleDocument(
        harness.pool,
        (await findManuscriptById(harness.pool, manuscript, viewer))!,
        ANONYMOUS,
      );
      expect(JSON.stringify(document)).not.toContain('landed');
    });

    it('through any of the reads themselves', async () => {
      const source = await makeSource(harness.pool, 'Public Book', 'public');
      await add(source, '45', SECRET);
      expect(await readPages(harness.pool, ANONYMOUS, source)).toEqual([]);
      expect(await findPage(harness.pool, ANONYMOUS, source, 1)).toBeNull();
      const waiting = await ready({ title: 'Public Book' }, [['45', SECRET]]);
      expect(await findTextImport(harness.pool, ANONYMOUS, waiting)).toBeNull();
      expect(await listTextImports(harness.pool, ANONYMOUS)).toEqual([]);
      expect(await listTextImports(harness.pool, viewer)).toHaveLength(1);
      expect(await findPosition(harness.pool, ANONYMOUS, source, '45')).toBeNull();
      expect((await searchTexts(harness.pool, ANONYMOUS, 'zeppelin')).total).toBe(0);
      expect((await countPages(harness.pool, ANONYMOUS, source)).pages).toBe(0);
    });

    it('in a public export, and is all in the private one', async () => {
      const source = await makeSource(harness.pool, 'Public Book', 'public');
      await add(source, '45', SECRET);
      await add(source, '', 'Plates.');
      const directory = await mkdtemp(join(tmpdir(), 'text-export-'));
      try {
        await exportCorpus(harness.pool, ANONYMOUS, join(directory, 'public'));
        const files = await readdir(join(directory, 'public'), { recursive: true });
        expect(files.filter((file) => file.includes('texts'))).toEqual([]);
        expect(await readFile(join(directory, 'public', 'README.md'), 'utf8')).not.toContain(
          'sources/texts',
        );
        await exportCorpus(harness.pool, viewer, join(directory, 'private'));
        expect(
          await readFile(join(directory, 'private', 'sources', 'texts', 'public-book.txt'), 'utf8'),
        ).toBe(`Public Book\n\n[page 45]\n\n${SECRET}\n\n[unnumbered page]\n\nPlates.\n`);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  it('keeps its pages in order when one is added between two or taken out', async () => {
    const source = await makeSource(harness.pool, 'Cable', 'private');
    expect(await add(source, '1', 'One.')).toBe(1);
    expect(await add(source, '3', 'Three.')).toBe(2);
    expect(await add(source, '4', 'Four.')).toBe(3);
    const idAt = async (position: number): Promise<number> =>
      (await findPage(harness.pool, viewer, source, position))!.id;
    const three = await idAt(2);
    expect(await add(source, '2', 'Two.', await idAt(1))).toBe(2);
    expect(await add(source, 'cover', 'Cover.', 0)).toBe(1);
    expect(await labels(source)).toEqual(['cover', '1', '2', '3', '4']);
    // Opened before the others were put in front of it, and still the page meant.
    expect(await savePage(harness.pool, source, three, { label: '3', body: 'Third.' })).toBe(4);
    expect(await findPage(harness.pool, viewer, source, 4)).toMatchObject({ body: 'Third.' });
    const two = await idAt(3);
    await deletePage(harness.pool, source, two);
    expect(await savePage(harness.pool, source, two, { label: '2', body: 'Late.' })).toBe('gone');
    expect(await add(source, '2b', 'Late.', two)).toBe('gone');
    expect(await findPage(harness.pool, viewer, source, 2)).toMatchObject({
      label: '1',
      total: 4,
      previous: 1,
      next: 4,
    });
    expect(await add(source, 'x', '  \n ')).toBe('empty');
    expect(await add(999_999, 'x', 'Nowhere.')).toBe('gone');
    // A source with a text can still be deleted; the pages go with it.
    expect(await deleteSource(harness.pool, source)).toBe('deleted');
  });

  it('is searched by every word, the whole phrase first, whatever the accents', async () => {
    const one = await makeSource(harness.pool, 'A Book', 'private');
    const two = await makeSource(harness.pool, 'B Book', 'private');
    await add(one, '7', 'It landed. The zeppelin was near.');
    await add(two, '45', SECRET);
    await add(two, '46', '100% sure');

    const found = await searchTexts(harness.pool, viewer, 'zeppelin landed');
    expect(found.hits.map((hit) => [hit.slug, hit.label])).toEqual([
      ['b-book', '45'],
      ['a-book', '7'],
    ]);
    expect(found.hits[0]!.snippet.filter((part) => part.match).map((part) => part.text)).toEqual([
      'zeppelin landed',
    ]);
    expect((await searchTexts(harness.pool, viewer, 'IASI')).total).toBe(1);
    expect((await searchTexts(harness.pool, viewer, '"zeppelin was"')).total).toBe(1);
    expect((await searchTexts(harness.pool, viewer, '%')).total).toBe(1);
    expect((await searchTexts(harness.pool, viewer, 'near', { sourceId: one })).total).toBe(1);
    expect((await searchTexts(harness.pool, viewer, '  ')).total).toBe(0);

    // What is pasted is looked for as the page prints it, not tidied as a citation.
    await add(two, '47', 'See https://doi.org/10.1000/report for it.');
    await add(two, '48', 'Report 10.1000/report');
    const address = await searchTexts(harness.pool, viewer, 'https://doi.org/10.1000/report');
    expect(address.hits.map((hit) => hit.label)).toEqual(['47']);
    expect((await searchTexts(harness.pool, viewer, 'report,')).total).toBe(0);
  });

  it('makes a source related to a section that names somebody in it', async () => {
    await makeEntity(harness.pool, 'place', 'Iași', 'private');
    const book = await makeSource(harness.pool, 'A Book', 'private');
    const kept = await makeSource(harness.pool, 'Z Kept', 'private');
    await add(book, '1', SECRET);
    await add(book, '2', 'Iasi again.');
    await add(book, '3', 'Elsewhere.');
    const { id } = await makeEssay(harness.pool, 'Chapter', 'private', 'x');
    await execute(
      harness.pool,
      `INSERT INTO source_link (source_item_id, target_item_id, relation) VALUES (?, ?, 'linked')`,
      [kept, id],
    );
    const material = await loadSectionMaterial(harness.pool, viewer, {
      essayId: id,
      markdown: 'In [[place:iasi]].',
    });
    expect(material.related.map(({ slug, reasons, hasText }) => [slug, reasons, hasText])).toEqual([
      ['z-kept', ['Kept with this chapter'], false],
      ['a-book', ['Its text names Iași (2 pages)'], true],
    ]);
  });

  describe('comes in from a file', () => {
    const described = {
      type: 'chapter',
      title: 'A Quiet Winter: Notes',
      authors: 'Popa, Ana',
      issued: '1998',
    };

    it('as a new private source with the details confirmed', async () => {
      const id = await ready(described, [
        [null, 'Cover.'],
        ['45', SECRET],
      ]);
      const page = await getPage(harness, `/admin/source-texts/${id}`, admin);
      expect(page.body).toContain('the title of the book it is in');
      expect(page.body).not.toContain('the year');

      const made = await postForm(harness, `/admin/source-texts/${id}`, admin, {
        _csrf: page.csrf,
        choice: 'new',
        ...described,
        containerTitle: 'Winters',
      });
      expect(made.location).toContain('source_text_added');
      const done = (await findTextImport(harness.pool, viewer, id))!;
      expect(done).toMatchObject({ state: 'imported', pages: [] });
      const source = (await findSourceById(harness.pool, done.sourceId!, viewer))!;
      expect(source).toMatchObject({
        visibility: 'private',
        issuedYear: 1998,
        containerTitle: 'Winters',
        cslType: 'chapter',
      });
      expect(await labels(source.id)).toEqual(['', '45']);

      // Pressed twice: once is enough.
      expect(
        await createFromTextImport(harness.pool, viewer, id, { described: done.described }),
      ).toEqual({
        ok: false,
        reason: 'not_ready',
      });
    });

    it('onto a source already here, but never on top of its text', async () => {
      const source = await makeSource(harness.pool, 'A quiet winter', 'private');
      expect(await suggestSource(harness.pool, viewer, described.title)).toMatchObject({
        slug: 'a-quiet-winter',
      });
      expect(await suggestSource(harness.pool, viewer, 'Another')).toBeNull();

      const first = await ready(described, [['1', 'One.']]);
      expect(
        await createFromTextImport(harness.pool, viewer, first, { slug: 'a-quiet-winter' }),
      ).toEqual({
        ok: true,
        sourceId: source,
        created: false,
        pages: 1,
      });

      const second = await ready(described, [['1', 'Other.']]);
      const page = await getPage(harness, `/admin/source-texts/${second}`, admin);
      const refused = await postForm(harness, `/admin/source-texts/${second}`, admin, {
        _csrf: page.csrf,
        choice: 'existing',
        sourceSlug: 'a-quiet-winter',
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.body).toContain('already has a text');
      expect(await createFromTextImport(harness.pool, viewer, second, { slug: 'nothing' })).toEqual(
        {
          ok: false,
          reason: 'unknown_source',
        },
      );
      const untitled = {
        ...(await findTextImport(harness.pool, viewer, second))!.described,
        title: ' ',
      };
      expect(
        await createFromTextImport(harness.pool, viewer, second, { described: untitled }),
      ).toEqual({
        ok: false,
        reason: 'untitled',
      });
      expect((await readPages(harness.pool, viewer, source)).map((p) => p.body)).toEqual(['One.']);
    });

    it('in more pages than one statement holds', async () => {
      const pages = Array.from({ length: 123 }, (_, n): [string, string] => [
        String(n + 1),
        `Page ${n + 1}`,
      ]);
      const id = await ready(described, pages);
      const outcome = await createFromTextImport(harness.pool, viewer, id, {
        described: (await findTextImport(harness.pool, viewer, id))!.described,
      });
      expect(outcome).toMatchObject({ ok: true, pages: 123 });
      const source = outcome.ok ? outcome.sourceId : 0;
      expect(await labels(source)).toEqual(pages.map(([label]) => label));
    });
  });

  it('is pasted, corrected and deleted through ordinary forms', async () => {
    const source = await makeSource(harness.pool, 'Cable', 'private');
    const url = `/admin/sources/${source}/text`;
    const { csrf: _csrf } = await getPage(harness, url, admin);
    const post = (path: string, fields: Record<string, string>) =>
      postForm(harness, `${url}${path}`, admin, { _csrf, ...fields });

    expect((await postForm(harness, url, admin, { label: '1', body: 'x' })).statusCode).toBe(403);
    await post('', { label: '1', body: 'First\r\nline.\r\n\r\n\r\nNext   one. ' });
    expect(await findPage(harness.pool, viewer, source, 1)).toMatchObject({
      label: '1',
      body: 'First\nline.\n\nNext one.',
    });
    const shown = await getPage(harness, `${url}?page=1`, admin);
    // Every form on the page posts to the page's own address.
    expect(shown.body).toContain(`action="${url}/delete"`);
    expect(shown.body).not.toContain('action="false');
    expect(shown.body).toContain('value="2"');

    const one = `/${(await findPage(harness.pool, viewer, source, 1))!.id}`;
    await post(one, { label: 'i', body: 'Corrected.' });
    expect(await labels(source)).toEqual(['i']);
    expect((await post(one, { label: 'i', body: ' ' })).location).toContain('source_page_empty');
    const unknown = await getPage(harness, `${url}?label=99`, admin);
    expect(unknown.body).toContain('No page is numbered 99.');
    expect((await getPage(harness, `${url}?page=5`, admin)).statusCode).toBe(404);

    const panel = await getPage(harness, `/admin/text-page?source=${source}&page=0`, admin);
    expect(panel.body).toContain('data-page-label="i"');
    expect((await getPage(harness, '/admin/text-page?source=x&page=1', admin)).statusCode).toBe(
      404,
    );

    await post(one, { then: 'delete' });
    await post('', { label: '', body: 'Again.' });
    expect((await post('/delete', {})).location).toBe(`${url}?msg=source_text_deleted`);
    expect((await countPages(harness.pool, viewer, source)).pages).toBe(0);
  });
});
