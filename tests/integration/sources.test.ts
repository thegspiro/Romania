/**
 * The Sources vertical slice, end to end through HTTP and MySQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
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
import { execute, queryOne } from '../../src/db/pool.js';
import { findSourceById, listSources, listSourceSuggestions } from '../../src/content/sources.js';
import { searchAllEntities } from '../../src/content/entities.js';
import { listUsesOfSource } from '../../src/content/mentions.js';
import { searchCorpus } from '../../src/content/search.js';
import { adminViewer, ANONYMOUS } from '../../src/content/visibility.js';
import { makeEntity, makeEssay } from './fixtures.js';

const available = await databaseAvailable();

describe.skipIf(!available)('sources', () => {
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

  async function create(fields: Record<string, string> = {}): Promise<number> {
    const page = await getPage(harness, '/admin/sources/new', admin);
    const result = await postForm(harness, '/admin/sources', admin, {
      ...sourceForm(fields),
      _csrf: page.csrf,
    });
    const id = /\/admin\/sources\/(\d+)\/edit/.exec(result.location ?? '')?.[1];
    if (id === undefined) throw new Error(`create failed: ${result.statusCode}`);
    return Number(id);
  }

  it('creates a source and stores it as CSL-JSON', async () => {
    const id = await create({
      title: 'The Hooligan Year',
      cslType: 'book',
      authors: 'Ionescu, Maria',
      publisher: 'Humanitas',
      issued: '1998',
    });

    const source = await findSourceById(harness.pool, id, adminViewer(harness.userId));
    expect(source?.csl.type).toBe('book');
    expect(source?.csl.author).toEqual([{ family: 'Ionescu', given: 'Maria' }]);
    expect(source?.issuedYear).toBe(1998);
  });

  it('offers languages by name and keeps one the list does not have', async () => {
    const id = await create({ title: 'Istoria Securității', language: 'ro' });
    const page = await getPage(harness, `/admin/sources/${id}/edit`, admin);
    expect(page.body).toContain('<option value="ro" selected>Romanian</option>');

    // What a Zotero import may hold. Losing it to a save would be silent.
    await execute(harness.pool, `UPDATE content_item SET language = 'en-US' WHERE id = ?`, [id]);
    const imported = await getPage(harness, `/admin/sources/${id}/edit`, admin);
    expect(imported.body).toContain('<option value="en-US" selected>');
    expect(imported.body).not.toContain('<option value="ro" selected>');
  });

  it('refuses a language too long to store, instead of failing', async () => {
    const page = await getPage(harness, '/admin/sources/new', admin);
    const result = await postForm(harness, '/admin/sources', admin, {
      ...sourceForm({ language: 'x'.repeat(21) }),
      _csrf: page.csrf,
    });
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('Choose a language from the list.');
  });

  it('stores the day of access when the month is written out', async () => {
    const id = await create({ accessed: '3 May 2024', issued: 'December 1989' });
    const source = await findSourceById(harness.pool, id, adminViewer(harness.userId));
    expect(source?.accessedOn).toBe('2024-05-03');
    expect(source?.issuedYear).toBe(1989);
  });

  it('offers the names already used, to the administrator only', async () => {
    await create({ title: 'One', containerTitle: 'Slavic Review', publisher: 'Humanitas' });
    await create({ title: 'Two', containerTitle: 'Slavic Review' });
    const page = await getPage(harness, '/admin/sources/new', admin);
    expect(page.body.match(/<option value="Slavic Review">/g)).toHaveLength(1);
    expect(page.body).toContain('<option value="Humanitas">');

    const none = await listSourceSuggestions(harness.pool, ANONYMOUS);
    expect(Object.values(none).flat()).toEqual([]);
  });

  it('offers each organization of the catalogue once, and no person', async () => {
    await makeEntity(harness.pool, 'organization', 'Securitate', 'private');
    await makeEntity(harness.pool, 'person', 'Ion Iliescu', 'private');
    await create({ title: 'One', authors: 'Securitate\nDeletant, Dennis' });
    await create({ title: 'Two', editors: 'Amnesty International' });
    await create({ title: 'Three', originatingAgency: 'Department of State' });

    const viewer = adminViewer(harness.userId);
    expect((await listSourceSuggestions(harness.pool, viewer)).organizations).toEqual([
      'Amnesty International',
      'Department of State',
      'Securitate',
    ]);
    expect((await listSourceSuggestions(harness.pool, ANONYMOUS)).organizations).toEqual([]);
    const page = await getPage(harness, '/admin/sources/new', admin);
    expect(page.body).toContain('<datalist id="organizations-used">');
    expect(page.body).toContain('<option value="Securitate">');
  });

  describe('the footnote shown before saving', () => {
    async function preview(fields: Record<string, string>, jar = admin) {
      const page = await getPage(harness, '/admin/sources/new', admin);
      return postForm(harness, '/admin/sources/preview', jar, {
        ...sourceForm(fields),
        _csrf: page.csrf,
      });
    }

    it('is the one a save would give, and stores nothing', async () => {
      const result = await preview({
        title: 'Ceausescu and the Securitate',
        authors: 'Deletant, Dennis',
      });
      const cited = JSON.parse(result.body) as { note: string; missing: string[] };
      expect(cited.note).toContain('Dennis Deletant, <i>Ceausescu and the Securitate</i>');
      expect(cited.missing).toContain('publisher');
      expect((await listSources(harness.pool, adminViewer(harness.userId))).total).toBe(0);
    });

    it('keeps what the form has no box for', async () => {
      const id = await create({ title: 'Memoirs', authors: 'Gaulle, Charles' });
      await execute(
        harness.pool,
        `UPDATE source_detail
            SET csl_json = JSON_SET(csl_json, '$.author[0]."non-dropping-particle"', 'de')
          WHERE content_item_id = ?`,
        [id],
      );
      const result = await preview({
        title: 'Memoirs',
        authors: 'Gaulle, Charles',
        sourceId: String(id),
      });
      expect((JSON.parse(result.body) as { note: string }).note).toContain('Charles de Gaulle');
    });

    it('escapes what is typed', async () => {
      const result = await preview({ title: '<img src=x onerror=alert(1)>' });
      expect((JSON.parse(result.body) as { note: string }).note).not.toContain('<img');
    });

    it('is for the administrator only', async () => {
      const result = await preview({ title: 'T' }, new Map());
      expect(result.statusCode).not.toBe(200);
    });
  });

  it('derives the scalar columns from the CSL record', async () => {
    // They exist so listings need not open the JSON; they must be written on
    // every save or sorting and filtering silently go stale.
    const id = await create({
      title: 'Journal Piece',
      cslType: 'article-journal',
      containerTitle: 'Slavic Review',
      issued: '2001',
    });

    const row = await queryOne<RowDataPacket & { container_title: string; issued_year: number }>(
      harness.pool,
      'SELECT container_title, issued_year FROM source_detail WHERE content_item_id = ?',
      [id],
    );
    expect(row?.container_title).toBe('Slavic Review');
    expect(row?.issued_year).toBe(2001);
  });

  it('generates a slug from a title with Romanian diacritics', async () => {
    await create({ title: 'Raport asupra Comisiei de la Iași' });
    const row = await queryOne<RowDataPacket & { slug: string }>(
      harness.pool,
      "SELECT slug FROM content_item WHERE kind = 'source' ORDER BY id DESC LIMIT 1",
    );
    expect(row?.slug).toBe('raport-asupra-comisiei-de-la-iasi');
  });

  it('disambiguates a repeated title', async () => {
    await create({ title: 'Same Title' });
    await create({ title: 'Same Title' });

    const rows = await listSources(harness.pool, adminViewer(harness.userId));
    const slugs = rows.items.map((item) => item.slug).sort();
    expect(slugs).toEqual(['same-title', 'same-title-2']);
  });

  it('rejects a source with no title', async () => {
    const page = await getPage(harness, '/admin/sources/new', admin);
    const result = await postForm(harness, '/admin/sources', admin, {
      ...sourceForm({ title: '' }),
      _csrf: page.csrf,
    });
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('A title is required');
  });

  it('rejects an invented source type', async () => {
    const page = await getPage(harness, '/admin/sources/new', admin);
    const result = await postForm(harness, '/admin/sources', admin, {
      ...sourceForm({ cslType: 'not-a-real-type' }),
      _csrf: page.csrf,
    });
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('Choose a source type');
  });

  it('keeps the slug stable when the title is edited', async () => {
    // Public source pages are meant to be cited by URL; fixing a typo in a
    // title must not break every citation that points at it.
    const id = await create({ title: 'Original Title' });
    const editPage = await getPage(harness, `/admin/sources/${id}/edit`, admin);

    await postForm(harness, `/admin/sources/${id}`, admin, {
      ...sourceForm({ title: 'Corrected Title' }),
      _csrf: editPage.csrf,
    });

    const source = await findSourceById(harness.pool, id, adminViewer(harness.userId));
    expect(source?.title).toBe('Corrected Title');
    expect(source?.slug).toBe('original-title');
    // The CSL id follows the slug, so citations keep resolving.
    expect(source?.csl.id).toBe('original-title');
  });

  it('keeps what an import recorded when the editor is saved unchanged', async () => {
    const id = await create({ title: 'War Memoirs' });
    const imported = {
      id: 'war-memoirs',
      type: 'book',
      title: 'War Memoirs',
      author: [{ family: 'Gaulle', 'non-dropping-particle': 'de', given: 'Charles' }],
      issued: { 'date-parts': [[1940], [1944]], circa: true },
      'original-date': { 'date-parts': [[1939]] },
      'collection-number': '12',
      note: 'Imported note.',
    };
    await harness.pool.query(
      'UPDATE source_detail SET csl_json = CAST(? AS JSON) WHERE content_item_id = ?',
      [JSON.stringify(imported), id],
    );

    const page = await getPage(harness, `/admin/sources/${id}/edit`, admin);
    expect(page.body).toContain('Charles de Gaulle');
    // Post back exactly what the form shows for this record.
    const shown = (name: string): string =>
      new RegExp(`name="${name}"[^>]*>([^<]*)</textarea>`).exec(page.body)?.[1] ??
      new RegExp(`name="${name}" value="([^"]*)"`).exec(page.body)?.[1] ??
      '';
    const saved = await postForm(harness, `/admin/sources/${id}`, admin, {
      ...sourceForm({
        title: 'War Memoirs',
        authors: shown('authors'),
        issued: shown('issued'),
        note: shown('note'),
      }),
      _csrf: page.csrf,
    });
    expect(saved.statusCode).toBe(302);

    const [rows] = await harness.pool.query<(RowDataPacket & { csl_json: unknown })[]>(
      'SELECT csl_json FROM source_detail WHERE content_item_id = ?',
      [id],
    );
    expect(rows[0]?.csl_json).toEqual(imported);
  });

  it('records published_at the first time an item becomes public', async () => {
    const id = await create({ title: 'To Publish', visibility: 'private' });
    const listing = await getPage(harness, '/admin/sources', admin);

    await postForm(harness, `/admin/sources/${id}/visibility`, admin, {
      _csrf: listing.csrf,
      visibility: 'public',
    });
    const first = await findSourceById(harness.pool, id, adminViewer(harness.userId));
    expect(first?.publishedAt).not.toBeNull();

    // Unpublishing keeps the original date for the audit trail.
    await postForm(harness, `/admin/sources/${id}/visibility`, admin, {
      _csrf: listing.csrf,
      visibility: 'private',
    });
    const second = await findSourceById(harness.pool, id, adminViewer(harness.userId));
    expect(second?.publishedAt?.getTime()).toBe(first?.publishedAt?.getTime());
  });

  it('searches accent-insensitively', async () => {
    await create({ title: 'Raport asupra Comisiei de la Iași' });
    const withoutDiacritics = await listSources(harness.pool, adminViewer(harness.userId), {
      search: 'Iasi',
    });
    expect(withoutDiacritics.total).toBe(1);
  });

  it('escapes LIKE wildcards in a search term', async () => {
    // Without escaping, searching for "%" matches every row.
    await create({ title: 'Ordinary Title' });
    const result = await listSources(harness.pool, adminViewer(harness.userId), { search: '%' });
    expect(result.total).toBe(0);
  });

  it('searches archival fields as well as the title', async () => {
    await create({
      title: 'Archival Item',
      archive: 'Arhivele Naționale',
      callNumber: 'ANR-12-45',
    });
    expect(
      (await listSources(harness.pool, adminViewer(harness.userId), { search: 'ANR-12' })).total,
    ).toBe(1);
    expect(
      (await listSources(harness.pool, adminViewer(harness.userId), { search: 'Arhivele' })).total,
    ).toBe(1);
  });

  describe('finding a source by its citation', () => {
    const viewer = (): ReturnType<typeof adminViewer> => adminViewer(harness.userId);

    async function found(search: string): Promise<string[]> {
      return (await listSources(harness.pool, viewer(), { search })).items.map((s) => s.title);
    }

    beforeEach(async () => {
      await create({
        title: 'Communist Terror in Romania',
        authors: 'Deletant, Dennis',
        issued: '1999',
        doi: '10.1000/terror.1999',
      });
      await create({
        title: 'Stalinism for All Seasons',
        authors: 'Tismăneanu, Vladimir',
        editors: 'Popescu, Ana',
        issued: '2003-12-01',
        note: 'Borrowed from a colleague',
      });
    });

    it('matches authors, editors, years and DOIs in the list, the search and the picker', async () => {
      const cases: [string, string][] = [
        ['Deletant', 'Communist Terror in Romania'],
        ['Deletant, Dennis', 'Communist Terror in Romania'],
        ['1999 deletant', 'Communist Terror in Romania'],
        ['terror deletant', 'Communist Terror in Romania'],
        ['https://doi.org/10.1000/terror.1999', 'Communist Terror in Romania'],
        ['tismaneanu', 'Stalinism for All Seasons'],
        ['popescu', 'Stalinism for All Seasons'],
        ['2003', 'Stalinism for All Seasons'],
      ];
      for (const [query, title] of cases) {
        expect(await found(query), query).toEqual([title]);

        const corpus = await searchCorpus(harness.pool, viewer(), query);
        expect(corpus.approximate, query).toBe(false);
        expect(
          corpus.hits.map((hit) => hit.title),
          query,
        ).toEqual([title]);

        const picked = await searchAllEntities(harness.pool, viewer(), query, ['source']);
        expect(
          picked.map((item) => item.title),
          query,
        ).toEqual([title]);
      }
    });

    it('finds a quoted name however its parts are ordered', async () => {
      const queries = ['"Dennis Deletant"', '"Deletant, Dennis"', '"deletant dennis"'];
      for (const query of [...queries, '"vladimir tismaneanu"']) {
        const title = query.includes('ennis')
          ? 'Communist Terror in Romania'
          : 'Stalinism for All Seasons';
        expect(await found(query), query).toEqual([title]);
        const { hits } = await searchCorpus(harness.pool, viewer(), query);
        expect(
          hits.map((hit) => hit.title),
          query,
        ).toEqual([title]);
        const picked = await searchAllEntities(harness.pool, viewer(), query, ['source']);
        expect(
          picked.map((item) => item.title),
          query,
        ).toEqual([title]);
      }
      // One person's first name beside another's surname is nobody.
      expect(await found('"Vladimir Popescu"')).toEqual([]);
    });

    it('finds every author of a long list', async () => {
      const authors = Array.from({ length: 80 }, (_, n) => `Surname${n}, Given${n}`);
      await create({ title: 'A Joint Report', authors: authors.join('\n') });
      expect(await found('"Given79 Surname79"')).toEqual(['A Joint Report']);
    });

    it('takes a DOI given as an address for exactly one work', async () => {
      await create({ title: 'Article One', doi: '10.1234/article.1' });
      await create({ title: 'Article Ten', doi: 'https://doi.org/10.1234/article.10' });

      const cases: [string, string[]][] = [
        ['https://doi.org/10.1234/article.1', ['Article One']],
        ['doi:10.1234/ARTICLE.10', ['Article Ten']],
        ['10.1234/article.1', ['Article One', 'Article Ten']],
        ['https://doi.org/10.1234/article.100', []],
      ];
      for (const [query, titles] of cases) {
        expect(await found(query), query).toEqual(titles);
        const { hits } = await searchCorpus(harness.pool, viewer(), query);
        expect(hits.map((hit) => hit.title).sort(), query).toEqual(titles);
        const picked = await searchAllEntities(harness.pool, viewer(), query, ['source']);
        expect(
          picked.map((item) => item.title),
          query,
        ).toEqual(titles);
      }
    });

    it('needs every word to match, and does not read a field name as a name', async () => {
      expect(await found('deletant 2003')).toEqual([]);
      expect(await found('family')).toEqual([]);
      // The month of a date is not its year.
      expect(await found('12')).toEqual([]);
    });

    it('does not offer a neighbouring year as a near miss', async () => {
      expect((await searchCorpus(harness.pool, viewer(), '1998')).hits).toEqual([]);
    });

    it('says who wrote a match, since that may be what matched', async () => {
      const [hit] = (await searchCorpus(harness.pool, viewer(), 'deletant')).hits;
      expect(hit?.byline).toBe('Deletant, 1999');
      const [picked] = await searchAllEntities(harness.pool, viewer(), 'deletant', ['source']);
      expect(picked?.byline).toBe('Deletant, 1999');
      const page = await getPage(harness, '/admin/search?q=deletant', admin);
      expect(page.body).toContain('Deletant, 1999');
    });

    it('tells a visitor nothing about a private source or a private note', async () => {
      expect((await listSources(harness.pool, ANONYMOUS, { search: 'deletant' })).total).toBe(0);
      await create({
        title: 'A Published Book',
        visibility: 'public',
        note: 'Lent by an informant',
      });
      expect((await listSources(harness.pool, ANONYMOUS, { search: 'informant' })).total).toBe(0);
      expect((await listSources(harness.pool, ANONYMOUS, { search: 'published' })).total).toBe(1);
    });
  });

  it('deletes a source that nothing cites', async () => {
    const id = await create({ title: 'Disposable' });
    const editPage = await getPage(harness, `/admin/sources/${id}/edit`, admin);

    const result = await postForm(harness, `/admin/sources/${id}/delete`, admin, {
      _csrf: editPage.csrf,
    });
    expect(result.location).toContain('msg=source_deleted');
    expect(await findSourceById(harness.pool, id, adminViewer(harness.userId))).toBeNull();
  });

  it('refuses to delete a source that is still cited', async () => {
    // The RESTRICT foreign key exists so removing a source cannot silently
    // break the apparatus of an essay that quotes it.
    const sourceId = await create({ title: 'Cited Source' });
    const essayResult = await execute(
      harness.pool,
      `INSERT INTO content_item (kind, slug, title, visibility)
       VALUES ('essay', 'an-essay', 'An Essay', 'private')`,
    );
    await execute(
      harness.pool,
      'INSERT INTO citation (citing_item_id, source_item_id) VALUES (?, ?)',
      [essayResult.insertId, sourceId],
    );

    const editPage = await getPage(harness, `/admin/sources/${sourceId}/edit`, admin);
    const result = await postForm(harness, `/admin/sources/${sourceId}/delete`, admin, {
      _csrf: editPage.csrf,
    });

    expect(result.location).toContain('msg=source_cited');
    expect(
      await findSourceById(harness.pool, sourceId, adminViewer(harness.userId)),
    ).not.toBeNull();
  });

  it('refuses to delete a source the text links to, and says where', async () => {
    const sourceId = await create({ title: 'Linked Source' });
    await makeEssay(harness.pool, 'A Chapter', 'private', 'See [[source:linked-source]].');

    const edit = `/admin/sources/${sourceId}/edit`;
    const { csrf } = await getPage(harness, edit, admin);
    const result = await postForm(harness, `/admin/sources/${sourceId}/delete`, admin, {
      _csrf: csrf,
    });
    expect(result.statusCode).toBe(302);
    expect(result.location).toBe(`${edit}?msg=source_cited`);

    const page = await getPage(harness, `${edit}?msg=source_cited`, admin);
    expect(page.body).toContain('it was not deleted');
    expect(page.body).toContain('href="/essays/a-chapter#p1"');
    expect(page.body).toContain('linked, not cited');
  });

  it('lists each place a source is used, with a link that opens', async () => {
    const id = await create({ title: 'Used Source', visibility: 'public' });
    const cite = (page: string): string => `Text[[cite:used-source${page}]].`;
    await makeEssay(
      harness.pool,
      'Chapter One',
      'public',
      `No source here.\n\n${cite('|45-47')}\n\n${cite('')} And [[source:used-source|the book]].`,
    );
    await makeEntity(harness.pool, 'person', 'Ana Popescu', 'public', {
      biography: `Born in Iași.\n\n${cite('|f. 12')}`,
    });
    await makeEssay(harness.pool, 'Hidden Chapter', 'private', cite('|99'));

    const uses = await listUsesOfSource(harness.pool, { id, slug: 'used-source' }, ANONYMOUS);
    expect(uses.map((use) => [use.title, use.places])).toEqual([
      [
        'Ana Popescu',
        [{ locator: 'f. 12', cited: true, blockIndex: 2, href: '/people/ana-popescu#p2' }],
      ],
      [
        'Chapter One',
        [
          { locator: '45-47', cited: true, blockIndex: 2, href: '/essays/chapter-one#p2' },
          { locator: null, cited: true, blockIndex: 3, href: '/essays/chapter-one#p3' },
          { locator: null, cited: false, blockIndex: 3, href: '/essays/chapter-one#p3' },
        ],
      ],
    ]);

    const visitor = await harness.app.inject({ method: 'GET', url: '/sources/used-source' });
    expect(visitor.body).toContain('cites 45-47');
    expect(visitor.body).not.toContain('Hidden Chapter');
    expect(visitor.body).not.toContain('hidden-chapter');

    // Every address in the list is a page, and the paragraph is on it.
    for (const { href } of uses.flatMap((use) => use.places)) {
      const [path, anchor] = href.split('#');
      const page = await harness.app.inject({ method: 'GET', url: path! });
      expect(page.statusCode, href).toBe(200);
      expect(page.body, href).toContain(`id="${anchor!}"`);
    }

    const editor = await getPage(harness, `/admin/sources/${id}/edit`, admin);
    expect(editor.body).toContain('Hidden Chapter');
  });

  it('shows only citing items the viewer may see', async () => {
    const sourceId = await create({ title: 'Public Source', visibility: 'public' });
    const privateEssay = await execute(
      harness.pool,
      `INSERT INTO content_item (kind, slug, title, visibility)
       VALUES ('essay', 'private-essay', 'Private Essay', 'private')`,
    );
    await execute(
      harness.pool,
      'INSERT INTO citation (citing_item_id, source_item_id) VALUES (?, ?)',
      [privateEssay.insertId, sourceId],
    );

    const anonymous = await harness.app.inject({ method: 'GET', url: '/sources/public-source' });
    expect(anonymous.statusCode).toBe(200);
    expect(anonymous.body).not.toContain('Private Essay');

    const asAdmin = await getPage(harness, '/sources/public-source', admin);
    expect(asAdmin.body).toContain('Private Essay');
  });

  it('renders Chicago output on the public page', async () => {
    await create({
      title: 'The Hooligan Year',
      cslType: 'book',
      authors: 'Ionescu, Maria',
      publisher: 'Humanitas',
      publisherPlace: 'Bucharest',
      issued: '1998',
      visibility: 'public',
    });

    const response = await harness.app.inject({ method: 'GET', url: '/sources/the-hooligan-year' });
    expect(response.body).toContain(
      'Ionescu, Maria. <i>The Hooligan Year</i>. Bucharest: Humanitas, 1998.',
    );
    expect(response.body).toContain(
      'Maria Ionescu, <i>The Hooligan Year</i> (Bucharest: Humanitas, 1998).',
    );
  });

  it('escapes a hostile title in the rendered page', async () => {
    await create({ title: '<script>alert(1)</script>', visibility: 'public' });
    const listing = await harness.app.inject({ method: 'GET', url: '/sources' });
    expect(listing.body).not.toContain('<script>alert(1)</script>');
  });

  it('returns 404 for a malformed slug rather than reaching the database', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: "/sources/' OR 1=1 --",
    });
    expect(response.statusCode).toBe(404);
  });

  it('writes an audit entry for a publish', async () => {
    const id = await create({ title: 'Auditable' });
    const listing = await getPage(harness, '/admin/sources', admin);
    await postForm(harness, `/admin/sources/${id}/visibility`, admin, {
      _csrf: listing.csrf,
      visibility: 'public',
    });

    const entry = await queryOne<RowDataPacket & { action: string; item_id: number }>(
      harness.pool,
      "SELECT action, item_id FROM audit_log WHERE action = 'source.publish' LIMIT 1",
    );
    expect(entry?.item_id).toBe(id);
  });
});
